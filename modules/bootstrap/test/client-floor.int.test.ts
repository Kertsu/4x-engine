import { rm, writeFile } from "node:fs/promises";
import { connect as openSocket } from "node:net";
import { join } from "node:path";

import { schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { routesOf } from "./api-routes.js";
import { copyFixturePack, writePackInfo } from "./content-packs.js";
import { createAppAsSent } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    startProxy,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Longer than a test, so that only what a test lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000, connectionMs: 50_000 };

/** No floor for `web`. */
const FLOOR = { ios: "1.4.0", android: "2.0" };

/** PACK_LOCK, which the engine keeps to itself: holding it keeps a booting server waiting. */
const PACK_LOCK = 4_000_000_003;

const PRODUCT = { id: "starter", reward: { resources: { alpha: 100 } } };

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

/** The fixture with a product to buy and `minClientVersion`, as a version of its own. */
async function packFolder(minClientVersion: Record<string, string> = FLOOR): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, "products.json"), JSON.stringify([PRODUCT]));
    await writePackInfo(directory, { minClientVersion });

    return directory;
}

/** A server with every route, and requests as the test sends them: no key unless it gives one. */
async function startApp(
    directory: string,
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const app = await createAppAsSent({
        databaseUrl,
        contentPackDir: directory,
        authSecret: "test",
        adminToken: "admin",
        maintenanceToken: "maintenance",
        receiptsFake: true,
        databaseLimits: PATIENT,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

const client = (platform: string, version: string) => ({
    "x-client-platform": platform,
    "x-client-version": version,
});

/** Too old for the floor of `ios`. */
const OLD_IOS = client("ios", "1.3.9");

async function statusOf(
    app: FastifyInstance,
    headers: Record<string, string>,
    url = "/accounts/me"
): Promise<number> {
    return (await app.inject({ method: "GET", url, headers })).statusCode;
}

describe("an app older than the floor of its platform", () => {
    it("is told to update, with the floor the pack wrote", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        const answer = await app.inject({
            method: "GET",
            url: "/accounts/me",
            headers: { ...player.headers, ...OLD_IOS },
        });

        expect(answer.statusCode).toBe(426);
        expect(answer.json()).toEqual({
            error: "CLIENT_UPDATE_REQUIRED",
            message: expect.any(String),
            platform: "ios",
            minVersion: "1.4.0",
        });
        expect(answer.headers["x-pack-hash"]).toMatch(/^[0-9a-f]{64}$/);
        expect(answer.headers["cache-control"]).toBe("no-store");
        expect(answer.headers["retry-after"]).toBeUndefined();
    });

    it.each([
        ["ios", "1.3.9", 426],
        ["ios", "1.3.99999999999999999999", 426],
        ["ios", "0", 426],
        ["ios", "1.4", 200],
        ["ios", "1.4.0", 200],
        ["ios", "1.4.0.0", 200],
        ["ios", "1.4.0+1", 200],
        ["ios", "1.10", 200],
        ["ios", "1.4.0.1", 200],
        ["android", "1.99.99", 426],
        ["android", "2", 200],
        ["android", "2.0.0+7", 200],
        ["android", "10.0", 200],
        ["IOS", "1.3", 426],
        ["Android", "1.9", 426],
        ["web", "0.0.1", 200],
        ["other", "0.0.1", 200],
    ])("%s %s gets %i", async (platform, version, status) => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        expect(await statusOf(app, { ...player.headers, ...client(platform, version) })).toBe(
            status
        );
    });

    it("gets the floor of its own platform", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        const answer = await app.inject({
            method: "GET",
            url: "/accounts/me",
            headers: { ...player.headers, ...client("ANDROID", "1.9") },
        });

        expect(answer.json()).toMatchObject({ platform: "android", minVersion: "2.0" });
    });

    it("can use everything on a pack without a floor", async () => {
        const app = await startApp(await packFolder({}));
        const player = await createAccount(app);

        expect(await statusOf(app, { ...player.headers, ...client("ios", "0") })).toBe(200);
    });
});

describe("an app goes on", () => {
    it.each([
        ["without the headers", {}],
        ["without a platform", { "x-client-version": "1.0" }],
        ["without a version", { "x-client-platform": "ios" }],
        ["with an unknown platform", client("windows", "1.0")],
        ["with a platform it can't read", client("i os", "1.0")],
        ["with an empty version", client("ios", "")],
        ["with a v", client("ios", "v1.0")],
        ["with a pre-release", client("ios", "1.0.0-beta")],
        ["with a space inside", client("ios", "1. 0")],
        ["with 33 characters", client("ios", "1." + "0.".repeat(15) + "0")],
        ["with no build metadata after +", client("ios", "1.0+")],
        ["with two versions in one header", client("ios", "1.0, 1.0")],
    ])("%s", async (_, headers) => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        expect(await statusOf(app, { ...player.headers, ...headers })).toBe(200);
    });

    it("with 32 characters only if it is new enough", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);
        const version = "1.3." + "0.".repeat(13) + "10";
        expect(version).toHaveLength(32);

        expect(await statusOf(app, { ...player.headers, ...client("ios", version) })).toBe(426);
    });

    it("with spaces around a version, which aren't part of it", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        expect(await statusOf(app, { ...player.headers, ...client(" ios ", " 1.3 ") })).toBe(426);
    });

    it("when it sends a header twice", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);
        await app.listen({ port: 0, host: "127.0.0.1" });
        const address = app.server.address();
        const port = address !== null && typeof address === "object" ? address.port : 0;

        const send = (lines: Array<string>) =>
            new Promise<string>((resolve, reject) => {
                const socket = openSocket(port, "127.0.0.1");
                let text = "";
                socket.on("data", (chunk) => (text += chunk.toString("latin1")));
                socket.on("close", () => resolve(text.split("\r\n")[0]));
                socket.on("error", reject);
                socket.write(
                    [
                        "GET /accounts/me HTTP/1.1",
                        "Host: localhost",
                        `Authorization: ${player.headers.authorization}`,
                        "Connection: close",
                        ...lines,
                        "",
                        "",
                    ].join("\r\n")
                );
            });

        // Once each, as a check that the request would be refused.
        expect(await send(["X-Client-Platform: ios", "X-Client-Version: 1.0"])).toBe(
            "HTTP/1.1 426 Upgrade Required"
        );
        expect(
            await send(["X-Client-Platform: ios", "X-Client-Version: 1.0", "X-Client-Version: 1.0"])
        ).toBe("HTTP/1.1 200 OK");
        expect(
            await send([
                "X-Client-Platform: ios",
                "X-Client-Platform: ios",
                "X-Client-Version: 1.0",
            ])
        ).toBe("HTTP/1.1 200 OK");
    });
});

/** The routes any app may use, by what the server registered. */
const ROUTES_FOR_ANY_APP = [
    "GET /content/manifest",
    "HEAD /content/manifest",
    "GET /content/files/:hash",
    "HEAD /content/files/:hash",
    "POST /auth/refresh",
    "POST /auth/logout",
    "POST /auth/sign-out-everywhere",
    "POST /accounts/me/deletion",
    "POST /bases/:baseId/receipts",
    "GET /health",
    "HEAD /health",
    "GET /ready",
    "HEAD /ready",
];

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

const isOperators = (route: string) => /^\w+ \/(admin|maintenance)\//.test(route);

describe("the routes", () => {
    it("all tell an old app to update, but the listed ones and those of operators", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);
        const routes = await routesOf(app);
        expect(routes).toContain("POST /bases/:baseId/training");
        expect(routes).toContain("POST /maintenance/prune");
        expect(routes.filter(isOperators).length).toBeGreaterThan(5);

        const forAnyApp: Array<string> = [];
        for (const route of routes) {
            const [name, path] = route.split(" ");
            const method = METHODS.find((known) => known === name);
            expect(method, route).toBeDefined();
            const answer = await app.inject({
                method,
                url: path.replaceAll(/:\w+/g, crypto.randomUUID()),
                headers: { ...player.headers, ...OLD_IOS },
            });
            if (answer.statusCode !== 426) {
                forAnyApp.push(route);
            }
        }

        expect(forAnyApp.toSorted()).toEqual(
            [...ROUTES_FOR_ANY_APP, ...routes.filter(isOperators)].toSorted()
        );
    });

    it("are told apart by the route the server found, not by the text of the URL", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);

        for (const url of [
            "/nowhere",
            "/content/manifest/",
            "/Content/manifest",
            "/content//manifest",
            "/content/manifest/x",
            "/content/manifest/../../accounts/me",
            "/AUTH/REFRESH",
            "/auth/refresh/",
            "/health/",
            "/admin",
            "/administrator/worlds",
            "/maintenance",
        ]) {
            const answer = await app.inject({
                method: url.includes("auth") ? "POST" : "GET",
                url,
                headers: { ...player.headers, ...OLD_IOS },
            });
            expect(answer.statusCode, url).toBe(426);
        }

        const listed = await app.inject({
            method: "GET",
            url: "/content/manifest?refresh=1",
            headers: { ...player.headers, ...OLD_IOS },
        });
        expect(listed.statusCode).toBe(200);
    });

    it("that a player needs to keep a session, get what they paid for or leave still work", async () => {
        const app = await startApp(await packFolder());
        const player = await createAccount(app);
        const base = await app.inject({
            method: "POST",
            url: "/bases",
            headers: { ...player.headers, "idempotency-key": crypto.randomUUID() },
        });
        expect(base.statusCode).toBe(201);
        const baseId = base.json<{ id: string }>().id;
        const old = (account: TestAccount) => ({ ...account.headers, ...OLD_IOS });

        const receipt = await app.inject({
            method: "POST",
            url: `/bases/${baseId}/receipts`,
            headers: old(player),
            payload: {
                provider: "fake",
                receipt: { transactionId: "paid-1", productId: PRODUCT.id },
            },
        });
        expect(receipt.statusCode).toBe(200);
        expect(receipt.json()).toMatchObject({ productId: PRODUCT.id, status: "granted" });

        const manifest = await app.inject({
            method: "GET",
            url: "/content/manifest",
            headers: old(player),
        });
        expect(manifest.statusCode).toBe(200);
        const [key] = Object.values(manifest.json<{ files: Record<string, string> }>().files);
        expect(await statusOf(app, OLD_IOS, `/content/files/${key}`)).toBe(200);

        const refreshed = await app.inject({
            method: "POST",
            url: "/auth/refresh",
            headers: OLD_IOS,
            payload: { refreshToken: player.refreshToken },
        });
        expect(refreshed.statusCode).toBe(200);
        const { accessToken } = refreshed.json<{ accessToken: string }>();

        const loggedOut = await app.inject({
            method: "POST",
            url: "/auth/logout",
            headers: { authorization: `Bearer ${accessToken}`, ...OLD_IOS },
        });
        expect(loggedOut.statusCode).toBe(204);

        const leaving = await createAccount(app);
        const deletion = await app.inject({
            method: "POST",
            url: "/accounts/me/deletion",
            headers: old(leaving),
        });
        expect(deletion.statusCode).toBe(201);
        expect(deletion.json()).toHaveProperty("deletesAt");
    });
});

describe("the order of the answers", () => {
    it("tells an app without a session to update before it asks for one", async () => {
        const app = await startApp(await packFolder());

        expect(await statusOf(app, OLD_IOS)).toBe(426);
        expect(await statusOf(app, { ...OLD_IOS, authorization: "Bearer nonsense" })).toBe(426);
        expect(await statusOf(app, client("ios", "1.4"))).toBe(401);
    });

    it("reads no body and saves no key, so the same request runs once the app is updated", async () => {
        const proxy = await startProxy(databaseUrl);
        const app = await startApp(await packFolder(), { databaseUrl: proxy.url });
        const player = await createAccount(app);
        const key = crypto.randomUUID();
        const found = (headers: Record<string, string>, payload: string) =>
            app.inject({
                method: "POST",
                url: "/bases",
                headers: {
                    ...player.headers,
                    ...headers,
                    "idempotency-key": key,
                    "content-type": "application/json",
                },
                payload,
            });

        // Anything that reads the session, the key or anything else waits for the database.
        proxy.freeze();
        const refused = await found(OLD_IOS, "{ not json");
        proxy.thaw();

        expect(refused.statusCode).toBe(426);
        expect(await database.select().from(schema.actionKeys)).toEqual([]);
        const updated = await found(client("ios", "1.4.0"), "{}");
        expect(updated.statusCode).toBe(201);
        expect(updated.headers["idempotent-replayed"]).toBeUndefined();
        const repeated = await found(client("ios", "1.4.0"), "{}");
        expect(repeated.headers["idempotent-replayed"]).toBe("true");
        expect(repeated.json<{ id: string }>().id).toBe(updated.json<{ id: string }>().id);
    });
});

describe("two servers on one database", () => {
    it("each use the floor of the pack they run", async () => {
        // The old server never checks whether its pack is still active: as one that hasn't yet.
        const old = await startApp(await packFolder({ ios: "1.4" }));
        const current = await startApp(await packFolder({ ios: "1.6" }));
        const player = await createAccount(current);
        const app = { ...player.headers, ...client("ios", "1.5") };

        expect(await statusOf(old, app)).toBe(200);
        expect(await statusOf(current, app)).toBe(426);
    });

    it("a server that is starting sends an old app on before it tells it to update", async () => {
        await startApp(await packFolder({ ios: "1.0" }));
        const turn = await database.$client.connect();
        onTestFinished(() => turn.release());
        await turn.query(`select pg_advisory_lock(${PACK_LOCK})`);
        let url = "";
        // As sent: a listening server takes no more hooks.
        const starting = createAppAsSent({
            databaseUrl,
            contentPackDir: await packFolder({ ios: "1.4" }),
            authSecret: "test",
            listen: async (app) => void (url = await app.listen({ host: "127.0.0.1", port: 0 })),
        });
        await expectSessions(
            database,
            "wait_event = 'advisory' and query like '%pg_advisory_lock(%'",
            1
        );

        const refused = await fetch(`${url}/accounts/me`, { headers: client("ios", "1.2") });
        expect([refused.status, (await refused.json()).error]).toEqual([503, "SERVER_STARTING"]);

        await turn.query(`select pg_advisory_unlock(${PACK_LOCK})`);
        const app = await starting;
        onTestFinished(() => app.close());
        const updated = await fetch(`${url}/accounts/me`, { headers: client("ios", "1.2") });
        expect([updated.status, (await updated.json()).error]).toEqual([
            426,
            "CLIENT_UPDATE_REQUIRED",
        ]);
    });

    it("an outdated server sends an old app on to one with the new pack first", async () => {
        const old = await startApp(await packFolder({ ios: "1.4" }), { packActiveCheckMs: 20 });
        const player = await createAccount(old);
        const current = await startApp(await packFolder({ ios: "1.0" }));
        await expect.poll(() => statusOf(old, {}, "/ready"), WAIT).toBe(503);
        const app = { ...player.headers, ...client("ios", "1.2") };

        const answer = await old.inject({ method: "GET", url: "/accounts/me", headers: app });

        expect(answer.statusCode).toBe(503);
        expect(answer.json()).toMatchObject({ error: "PACK_OUTDATED" });
        expect(await statusOf(current, app)).toBe(200);
    });
});
