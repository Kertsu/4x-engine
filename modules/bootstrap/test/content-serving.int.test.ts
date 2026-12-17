import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, writePackInfo } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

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
        expectUnknownFile(await getFile(older, newUnits));
        expect((await getFile(newer, newUnits)).statusCode).toBe(200);
        expect((await getFile(older, oldManifest.files["units.json"] ?? "")).statusCode).toBe(200);
        expect(
            (await database.select().from(schema.packVersions)).map((row) => row.active)
        ).toEqual(expect.arrayContaining([true, false]));
    });
});
