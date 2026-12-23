import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { connect as openSocket, type Socket } from "node:net";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, writePackInfo } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

/** A drop table that hides its chances, and a weight that only the server may know. */
const SECRET_TABLE = {
    id: "secret",
    showOdds: false,
    entries: [
        { id: "rare", weight: 7, reward: { resources: { beta: 1 } } },
        { id: "common", weight: 93, reward: {} },
    ],
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** The fixture with a hidden drop table and a server-only events.json, as its own version. */
async function packFolder(): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, "drops.json"), JSON.stringify([SECRET_TABLE]));
    await writePackInfo(directory, { serverOnly: ["events.json"] });

    return directory;
}

async function startApp(
    contentPackDir: string,
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        databaseLimits: PATIENT,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

type Manifest = { id: string; version: string; hash: string; files: Record<string, string> };

async function manifestOf(app: FastifyInstance): Promise<Manifest> {
    const { headers } = await createAccount(app);
    const response = await app.inject({ method: "GET", url: "/content/manifest", headers });
    expect(response.statusCode).toBe(200);

    return response.json<Manifest>();
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const getFile = (app: FastifyInstance, key: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: `/content/files/${key}`, headers });

/** The hashes of every file the database keeps for its active pack, by path. */
async function storedFileHashes(): Promise<Record<string, string>> {
    const rows = await database.select().from(schema.packVersions);
    const active = rows.find((row) => row.active);
    expect(active).toBeDefined();

    return active?.fileHashes ?? {};
}

describe("the manifest", () => {
    it("lists every file clients may get, and none that the pack hides", async () => {
        const app = await startApp(await packFolder());

        const manifest = await manifestOf(app);

        const hidden = ["drops.json", "events.json"];
        const all = Object.keys(await storedFileHashes());
        expect(all).toEqual(expect.arrayContaining(hidden));
        expect(Object.keys(manifest.files).toSorted()).toEqual(
            all.filter((path) => !hidden.includes(path)).toSorted()
        );
        expect(manifest).toMatchObject({
            id: "fixture",
            hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
    });

    it("is only for signed-in players, and not kept by caches", async () => {
        const app = await startApp(await packFolder());
        const { headers } = await createAccount(app);

        const anonymous = await app.inject({ method: "GET", url: "/content/manifest" });
        const signedIn = await app.inject({ method: "GET", url: "/content/manifest", headers });

        expect(anonymous.statusCode).toBe(401);
        expect(signedIn.statusCode).toBe(200);
        expect(signedIn.headers["cache-control"]).toBe("no-store");
    });
});

describe("a file", () => {
    it("is the bytes its key is the hash of, and what the pack says", async () => {
        const directory = await packFolder();
        const app = await startApp(directory);
        const manifest = await manifestOf(app);
        const stored = await storedFileHashes();

        for (const [path, key] of Object.entries(manifest.files)) {
            const response = await getFile(app, key);

            expect(response.statusCode, path).toBe(200);
            expect(sha256(response.rawPayload), path).toBe(key);
            expect(response.headers).toMatchObject({
                "cache-control": "public, max-age=31536000, immutable",
                "content-type": "application/json; charset=utf-8",
                vary: "accept-encoding",
            });
            if (path !== "pack.json") {
                expect(key, path).toBe(stored[path]);
                const written: unknown = JSON.parse(await readFile(join(directory, path), "utf8"));
                expect(response.json(), path).toEqual(written);
            }
        }
    });

    it("gives clients pack.json without the files they don't get", async () => {
        const app = await startApp(await packFolder());
        const manifest = await manifestOf(app);

        const response = await getFile(app, manifest.files["pack.json"] ?? "");

        expect(response.json()).toEqual({
            id: "fixture",
            version: manifest.version,
            minClientVersion: {},
        });
    });

    it.each([
        [undefined, undefined],
        ["", undefined],
        ["identity", undefined],
        ["gzip", "gzip"],
        ["br", "br"],
        ["gzip, deflate, br", "br"],
        ["br;q=0.5, gzip", "gzip"],
        ["*", "br"],
        ["*, br;q=0", "gzip"],
        ["gzip;q=0.5, identity", undefined],
        ["deflate", undefined],
        ["identity;q=0, deflate", undefined],
        ["GZIP;Q=1", "gzip"],
    ])("with Accept-Encoding %j comes as %s", async (accepted, encoding) => {
        const app = await startApp(await packFolder());
        const key = (await manifestOf(app)).files["buildings.json"] ?? "";
        const plain = (await getFile(app, key)).rawPayload;

        const response = await getFile(
            app,
            key,
            accepted === undefined ? {} : { "accept-encoding": accepted }
        );

        expect(response.headers["content-encoding"]).toBe(encoding);
        const body = response.rawPayload;
        const decoded =
            encoding === "br"
                ? brotliDecompressSync(body)
                : encoding === "gzip"
                  ? gunzipSync(body)
                  : body;
        expect(decoded.equals(plain)).toBe(true);
        expect(sha256(decoded)).toBe(key);
        if (encoding) {
            expect(body.length).toBeLessThan(plain.length);
        }
    });

    it("needs no session", async () => {
        const app = await startApp(await packFolder());
        const key = (await manifestOf(app)).files["units.json"] ?? "";

        const response = await getFile(app, key, { authorization: "Bearer nonsense" });

        expect(response.statusCode).toBe(200);
    });

    it.each([
        ["a hash no file has", "0".repeat(64)],
        ["no hash", "not-a-hash"],
        ["a name that objects have", "__proto__"],
    ])("is 404 UNKNOWN_PACK_FILE for %s, and not kept by caches", async (_, key) => {
        const app = await startApp(await packFolder());

        const response = await getFile(app, key);

        expectUnknownFile(response);
    });

    it("is 404 for a file the pack hides, also when its hash is known", async () => {
        const app = await startApp(await packFolder());
        const stored = await storedFileHashes();

        for (const path of ["drops.json", "events.json"]) {
            expectUnknownFile(await getFile(app, stored[path] ?? ""));
        }
    });
});

function expectUnknownFile(response: LightMyRequestResponse) {
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "UNKNOWN_PACK_FILE", message: "UNKNOWN_PACK_FILE" });
    expect(response.headers["cache-control"]).toBe("no-store");
}

describe("X-Pack-Hash", () => {
    it("is on every answer no cache may keep, which says so", async () => {
        const app = await startApp(await packFolder(), { databaseLimits: { lockMs: 200 } });
        const { hash } = await manifestOf(app);
        const { headers } = await createAccount(app);
        const json = { "content-type": "application/json" };

        const answers = {
            ok: await app.inject({ method: "GET", url: "/time", headers }),
            created: await app.inject({ method: "POST", url: "/accounts", payload: { name: "a" } }),
            head: await app.inject({ method: "HEAD", url: "/content/manifest", headers }),
            unauthorized: await app.inject({ method: "GET", url: "/accounts/me" }),
            "unknown route": await app.inject({ method: "GET", url: "/nothing-here" }),
            "unreadable body": await app.inject({
                method: "POST",
                url: "/accounts",
                headers: json,
                payload: "{",
            }),
            "unknown file": await getFile(app, "0".repeat(64)),
            "no body": await app.inject({ method: "POST", url: "/auth/logout", headers }),
        };
        const statuses = Object.fromEntries(
            Object.entries(answers).map(([name, answer]) => [name, answer.statusCode])
        );

        expect(statuses).toEqual({
            ok: 200,
            created: 201,
            head: 200,
            unauthorized: 401,
            "unknown route": 404,
            "unreadable body": 400,
            "unknown file": 404,
            "no body": 204,
        });
        for (const [name, answer] of Object.entries(answers)) {
            expect(answer.headers["x-pack-hash"], name).toBe(hash);
            expect(answer.headers["cache-control"], name).toBe("no-store");
        }
    });

    it("is not on a file, which caches keep, so that they never hand out an old one", async () => {
        const app = await startApp(await packFolder());
        const { headers } = await createAccount(app);
        const { hash, files } = await manifestOf(app);
        const url = `/content/files/${files["units.json"]}`;

        const manifest = await app.inject({ method: "GET", url: "/content/manifest", headers });
        const answers = [
            await app.inject({ method: "GET", url }),
            await app.inject({ method: "GET", url, headers: { "accept-encoding": "gzip" } }),
            await app.inject({ method: "HEAD", url }),
        ];

        expect(manifest.headers).toMatchObject({
            "x-pack-hash": hash,
            "cache-control": "no-store",
        });
        for (const answer of answers) {
            expect(answer.statusCode).toBe(200);
            expect(answer.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
            expect(answer.headers).not.toHaveProperty("x-pack-hash");
        }
    });

    it("is not on a file over a real connection either", async () => {
        const app = await startApp(await packFolder());
        const { hash, files } = await manifestOf(app);
        const target = await listen(app);

        const file = await rawRequest(
            await openConnection(target),
            `GET /content/files/${files["units.json"]} HTTP/1.1`
        );
        const unknown = await rawRequest(
            await openConnection(target),
            `GET /content/files/${"0".repeat(64)} HTTP/1.1`
        );

        expect(file).toMatch(/^HTTP\/1.1 200/);
        expect(file.toLowerCase()).not.toContain("x-pack-hash");
        expect(file).toContain("cache-control: public, max-age=31536000, immutable");
        expect(unknown).toMatch(/^HTTP\/1.1 404/);
        expect(unknown).toContain(`x-pack-hash: ${hash}`);
        expect(unknown).toContain("cache-control: no-store");
    });

    it("is on a busy server's 503", async () => {
        const app = await startApp(await packFolder(), { databaseLimits: { lockMs: 200 } });
        const { hash } = await manifestOf(app);
        const unlock = await lockTable("accounts");
        onTestFinished(unlock);

        const response = await app.inject({
            method: "POST",
            url: "/accounts",
            payload: { name: "late" },
        });

        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({ error: "SERVER_BUSY" });
        expect(response.headers["x-pack-hash"]).toBe(hash);
    });

    it("is on a 500", async () => {
        const app = await startApp(await packFolder());
        const { hash } = await manifestOf(app);
        const { headers } = await createAccount(app);
        await database.execute("alter table accounts rename to gone");

        const response = await app.inject({ method: "GET", url: "/accounts/me", headers });

        expect(response.statusCode).toBe(500);
        expect(response.headers["x-pack-hash"]).toBe(hash);
    });

    it("is on the answers Fastify gives before any hook: a URL it can't read, and while it stops", async () => {
        const app = await startApp(await packFolder(), { logger: false });
        const { hash } = await manifestOf(app);
        const target = await listen(app);

        const badUrl = await rawRequest(await openConnection(target), "GET /%zz HTTP/1.1");
        expect(badUrl).toMatch(/^HTTP\/1.1 400/);
        expect(badUrl).toContain(`x-pack-hash: ${hash}`);
        expect(badUrl).toContain("cache-control: no-store");

        // A request in progress keeps the server from closing; a connection that sent nothing
        // yet stays open meanwhile, and its first request comes too late.
        const silent = await openConnection(target);
        const unlock = await lockTable("accounts");
        onTestFinished(unlock);
        const inProgress = rawRequest(
            await openConnection(target),
            "POST /accounts HTTP/1.1",
            JSON.stringify({ name: "slow" })
        );
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        const closed = app.close();
        await expect.poll(() => isRefused(target), WAIT).toBe(true);

        const stopping = await rawRequest(silent, "GET /accounts/me HTTP/1.1");
        expect(stopping).toMatch(/^HTTP\/1.1 503/);
        expect(stopping).toContain(`x-pack-hash: ${hash}`);
        expect(stopping).toContain("cache-control: no-store");

        await unlock();
        expect(await inProgress).toContain(`x-pack-hash: ${hash}`);
        await closed;
    });
});

describe("two servers of one game", () => {
    it("each serve the pack they run, also after the other has made a newer one active", async () => {
        const oldDirectory = await packFolder();
        const older = await startApp(oldDirectory);
        const newDirectory = await packFolder();
        const unitsFile = join(newDirectory, "units.json");
        const units: Array<unknown> = JSON.parse(await readFile(unitsFile, "utf8"));
        await writeFile(unitsFile, JSON.stringify(units.toReversed()));
        const newer = await startApp(newDirectory);

        const oldManifest = await manifestOf(older);
        const newManifest = await manifestOf(newer);
        const newUnits = newManifest.files["units.json"] ?? "";

        expect(oldManifest.hash).not.toBe(newManifest.hash);
        expect(oldManifest.files["units.json"]).not.toBe(newUnits);
        expect(oldManifest.files["buildings.json"]).toBe(newManifest.files["buildings.json"]);
        expect((await older.inject({ method: "GET", url: "/time" })).headers["x-pack-hash"]).toBe(
            oldManifest.hash
        );
        expectUnknownFile(await getFile(older, newUnits));
        expect((await getFile(newer, newUnits)).statusCode).toBe(200);
        expect((await getFile(older, oldManifest.files["units.json"] ?? "")).statusCode).toBe(200);
        expect(
            (await database.select().from(schema.packVersions)).map((row) => row.active)
        ).toEqual(expect.arrayContaining([true, false]));
    });
});

/** Locks `table` until the returned function is called; calling it again does nothing. */
async function lockTable(table: string): Promise<() => Promise<void>> {
    const blocker = await database.$client.connect();
    await blocker.query(`begin; lock table ${table} in access exclusive mode`);
    let locked = true;

    return async () => {
        if (locked) {
            locked = false;
            await blocker.query("rollback");
            blocker.release();
        }
    };
}

type Target = { host: string; port: number };

async function listen(app: FastifyInstance): Promise<Target> {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
        throw new Error(`not listening on a port: ${address}`);
    }

    return { host: "127.0.0.1", port: address.port };
}

async function openConnection(target: Target): Promise<Socket> {
    const socket = openSocket(target);
    onTestFinished(() => socket.destroy());
    await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));

    return socket;
}

/** Sends one request on `socket` and gives the whole answer as text, once the server closes it. */
function rawRequest(socket: Socket, requestLine: string, body?: string): Promise<string> {
    return new Promise((resolve, reject) => {
        let answer = "";
        socket.on("data", (chunk: Buffer) => (answer += chunk.toString()));
        socket.once("end", () => resolve(answer));
        socket.once("error", reject);
        const headers = [
            requestLine,
            "Host: localhost",
            "Connection: close",
            ...(body === undefined
                ? []
                : [
                      "Content-Type: application/json",
                      `Content-Length: ${Buffer.byteLength(body)}`,
                      `Idempotency-Key: ${crypto.randomUUID()}`,
                  ]),
        ];
        socket.write(`${headers.join("\r\n")}\r\n\r\n${body ?? ""}`);
    });
}

function isRefused(target: Target): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = openSocket(target);
        socket.once("connect", () => resolve(false)).once("error", () => resolve(true));
        socket.once("connect", () => socket.destroy());
    });
}
