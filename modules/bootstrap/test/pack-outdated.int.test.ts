import { readFile, rm } from "node:fs/promises";
import { connect as openSocket } from "node:net";
import { join } from "node:path";

import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { copyFixturePack, fixturePack, writePackInfo } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp, createAppAsSent } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    insertOldRows,
    startPostgres,
    startProxy,
    WAIT,
} from "./test-database.js";

/** Every check a server made, by the hash it checked, once it has ended. */
const checks = vi.hoisted(() => new Array<{ hash: string; outcome: boolean | "failed" }>());

/** How many checks have started, of every server. */
const started = vi.hoisted(() => ({ count: 0 }));

/** Real, but remembers each check of the active pack. */
vi.mock(import("@4x-engine/persistence"), async (importOriginal) => {
    const persistence = await importOriginal();
    return {
        ...persistence,
        openActivePackCheck: (...args: Parameters<typeof persistence.openActivePackCheck>) => {
            const [, hash] = args;
            const check = persistence.openActivePackCheck(...args);
            const ask = () =>
                (started.count++, check.ask()).then(
                    (answer) => (checks.push({ hash, outcome: answer.isActive }), answer),
                    (error: unknown) => {
                        checks.push({ hash, outcome: "failed" });
                        throw error;
                    }
                );

            return { ...check, ask };
        },
    };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Short, so that a test waits little for a server to notice. */
const CHECK_MS = 20;

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000, connectionMs: 50_000 };

/** PACK_LOCK, which the engine keeps to itself. */
const PACK_LOCK = 4_000_000_003;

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

/** A copy of the fixture pack as a version of its own. */
async function newPack(): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));

    return directory;
}

/** A server on the pack in `directory` that checks it often, closed when the test ends. */
async function startApp(
    directory: string,
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: directory,
        authSecret: "test",
        packActiveCheckMs: CHECK_MS,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

/** The full hash of the database's active pack. */
async function activeHash(): Promise<string> {
    const rows = await database.select().from(schema.packVersions);

    return rows.filter(({ active }) => active).map(({ hash }) => hash)[0];
}

/** Waits until servers on the pack with `hash` have ended `count` more checks than now. */
async function checksPass(hash: string, count = 2) {
    const ended = () => checks.filter((check) => check.hash === hash).length;
    const target = ended() + count;
    await vi.waitUntil(() => ended() >= target, WAIT);
}

/** How many checks failed so far, of every server. */
const failed = () => checks.filter((check) => check.outcome === "failed").length;

const readiness = async (app: FastifyInstance) =>
    (await app.inject({ method: "GET", url: "/ready" })).statusCode;

it("refuses every request once another server made its pack active, and that one goes on", async () => {
    const old = await startApp(await newPack());
    const player = await createAccount(old);
    expect(await readiness(old)).toBe(200);

    const current = await startApp(await newPack());

    await expect.poll(() => readiness(old), WAIT).toBe(503);
    const key = crypto.randomUUID();
    const refused = await old.inject({
        method: "POST",
        url: "/bases",
        headers: { ...player.headers, "idempotency-key": key },
        payload: {},
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("1");
    expect(refused.json()).toMatchObject({ error: "PACK_OUTDATED" });
    // The hook comes first: a stranger learns nothing else either.
    for (const url of ["/accounts/me", "/nowhere", "/ready"]) {
        const answer = await old.inject({ method: "GET", url });
        expect([answer.statusCode, answer.json().error]).toEqual([503, "PACK_OUTDATED"]);
    }
    expect((await old.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect(await database.select().from(schema.actionKeys)).toEqual([]);
    expect(await database.select().from(schema.bases)).toEqual([]);

    expect(await readiness(current)).toBe(200);
    const sentAgain = await current.inject({
        method: "POST",
        url: "/bases",
        headers: { ...player.headers, "idempotency-key": key },
        payload: {},
    });
    expect(sentAgain.statusCode).toBe(201);
    await checksPass(await activeHash());
    expect(await readiness(current)).toBe(200);
});

it("notices while requests hold every connection, and lets them finish", async () => {
    const old = await startApp(await newPack(), {
        databasePoolSize: 2,
        databaseLimits: PATIENT,
    });
    // Past every hook, the third waits for a connection: its work hasn't started.
    let admitted = false;
    old.addHook("preHandler", async (request) => {
        admitted ||= JSON.stringify(request.body).includes("third");
    });
    const blocker = await database.$client.connect();
    await blocker.query("begin; lock table accounts in access exclusive mode");
    const inProgress = ["first", "second"].map((name) =>
        old.inject({ method: "POST", url: "/accounts", payload: { name } })
    );
    await expectSessions(database, "wait_event_type = 'Lock'", 2);
    const waiting = old.inject({ method: "POST", url: "/accounts", payload: { name: "third" } });
    await vi.waitUntil(() => admitted, WAIT);

    await startApp(await newPack());

    await expect.poll(() => readiness(old), WAIT).toBe(503);
    const refused = await old.inject({ method: "POST", url: "/accounts", payload: { name: "x" } });
    expect(refused.statusCode).toBe(503);
    await blocker.query("rollback");
    blocker.release();
    expect((await Promise.all(inProgress)).map((answer) => answer.statusCode)).toEqual([201, 201]);
    expect((await waiting).json()).toMatchObject({ error: "PACK_OUTDATED" });
    expect(await database.select().from(schema.accounts)).toHaveLength(2);
});

it("refuses a request whose body arrives after the server noticed", async () => {
    const old = await startApp(await newPack());
    let admitted = false;
    old.addHook("onRequest", async (request) => void (admitted ||= request.url === "/bases"));
    const player = await createAccount(old);
    const url = await old.listen({ host: "127.0.0.1", port: 0 });
    const socket = openSocket({ host: "127.0.0.1", port: Number(new URL(url).port) });
    onTestFinished(() => void socket.destroy());
    let answer = "";
    socket.on("data", (chunk: Buffer) => (answer += chunk.toString()));
    socket.write(
        [
            "POST /bases HTTP/1.1",
            "host: localhost",
            `authorization: ${player.headers.authorization}`,
            `idempotency-key: ${crypto.randomUUID()}`,
            "content-type: application/json",
            "content-length: 2",
            "",
            "{",
        ].join("\r\n")
    );
    await vi.waitUntil(() => admitted, WAIT);

    await startApp(await newPack());
    await expect.poll(() => readiness(old), WAIT).toBe(503);
    socket.write("}");

    await vi.waitUntil(() => answer.includes("}"), WAIT);
    expect(answer).toMatch(/^HTTP\/1.1 503 /);
    expect(answer).toContain('"error":"PACK_OUTDATED"');
    expect(await database.select().from(schema.bases)).toEqual([]);
    expect(await database.select().from(schema.actionKeys)).toEqual([]);
});

it("stops an operator's maintenance pass after the step in progress", async () => {
    const old = await startApp(await newPack(), {
        maintenanceToken: "maintenance",
        databaseLimits: PATIENT,
    });
    const player = await createAccount(old);
    const founded = await old.inject({ method: "POST", url: "/bases", headers: player.headers });
    // The pass sees these rows only once its step can go on.
    const { pass } = await database.transaction(async (transaction) => {
        await transaction.execute("lock table spawn_arrivals in access exclusive mode");
        await insertOldRows(transaction, founded.json().id);
        const answer = old.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        await expectSessions(database, "wait_event_type = 'Lock'", 1);

        await startApp(await newPack());
        await expect.poll(() => readiness(old), WAIT).toBe(503);

        // In an object, or the transaction would wait for it.
        return { pass: answer };
    });

    expect((await pass).json()).toMatchObject({ error: "PACK_OUTDATED" });
    expect(await database.select().from(schema.allianceMemberships)).toHaveLength(1);
});

it("makes its pack active only once it listens, and takes no player before", async () => {
    const old = await startApp(await newPack());
    const hash = await activeHash();
    const turn = await database.$client.connect();
    await turn.query(`select pg_advisory_lock(${PACK_LOCK})`);
    let url = "";
    // As sent: a listening server takes no more hooks.
    const starting = createAppAsSent({
        databaseUrl,
        contentPackDir: await newPack(),
        authSecret: "test",
        packActiveCheckMs: CHECK_MS,
        listen: async (app) => void (url = await app.listen({ host: "127.0.0.1", port: 0 })),
    });
    await expectSessions(
        database,
        "wait_event = 'advisory' and query like '%pg_advisory_lock(%'",
        1
    );

    expect((await fetch(`${url}/ready`)).status).toBe(503);
    const time = await fetch(`${url}/time`);
    expect([time.status, (await time.json()).error]).toEqual([503, "SERVER_STARTING"]);
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect(await activeHash()).toBe(hash);
    await turn.query(`select pg_advisory_unlock(${PACK_LOCK})`);
    turn.release();

    const current = await starting;
    onTestFinished(() => current.close());
    expect((await fetch(`${url}/ready`)).status).toBe(200);
    await expect.poll(() => readiness(old), WAIT).toBe(503);
});

it("stays the active pack when a new server can't listen", async () => {
    const old = spawnServer(databaseUrl, { PACK_ACTIVE_CHECK_SECONDS: "0.02" });
    const url = await old.listening();
    const hash = await activeHash();

    const blocked = spawnServer(databaseUrl, {
        CONTENT_PACK: await newPack(),
        PORT: new URL(url).port,
        PACK_ACTIVE_CHECK_SECONDS: "0.02",
    });

    expect(await blocked.exited).toBe(1);
    expect(blocked.output()).toContain("EADDRINUSE");
    expect(await database.select().from(schema.packVersions)).toHaveLength(1);
    expect(await activeHash()).toBe(hash);
    expect((await fetch(`${url}/ready`)).status).toBe(200);
}, 120_000);

it("stops without waiting for a check that hangs", async () => {
    const proxy = await startProxy(databaseUrl);
    const old = await createApp({
        databaseUrl: proxy.url,
        contentPackDir: await newPack(),
        authSecret: "test",
        packActiveCheckMs: CHECK_MS,
        databaseLimits: PATIENT,
    });
    await checksPass(await activeHash());

    proxy.freeze();
    // One in progress now hangs: the one running at the freeze, or the next one.
    await vi.waitUntil(() => started.count > checks.length, WAIT);
    let closed = false;
    void old.close().then(() => (closed = true));

    // Far less than the check's own limit, 55 seconds.
    await vi.waitUntil(() => closed, { timeout: 10_000, interval: 20 });
    proxy.thaw();
});

it("stops its loops after the step in progress, and still shuts down cleanly", async () => {
    const server = spawnServer(databaseUrl, {
        PRUNE_INTERVAL_MINUTES: "0.001",
        PACK_ACTIVE_CHECK_SECONDS: "0.02",
        DATABASE_LOCK_TIMEOUT_SECONDS: "300",
        DATABASE_QUERY_TIMEOUT_SECONDS: "300",
        DATABASE_TRANSACTION_TIMEOUT_SECONDS: "300",
    });
    const url = await server.listening();
    const post = (path: string, token?: string) =>
        fetch(`${url}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "idempotency-key": crypto.randomUUID(),
                ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ name: "player" }),
        });
    const { accessToken } = await (await post("/accounts")).json();
    const { id } = await (await post("/bases", accessToken)).json();
    // The pass sees these rows only once its step can go on.
    await database.transaction(async (transaction) => {
        await transaction.execute("lock table spawn_arrivals in access exclusive mode");
        await insertOldRows(transaction, id);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);

        await startApp(await newPack());
        await expect.poll(async () => (await fetch(`${url}/ready`)).status, WAIT).toBe(503);
    });

    await vi.waitUntil(() => server.output().includes("maintenance stopped (PACK_OUTDATED)"), WAIT);
    expect(server.output()).toContain("another pack is active");
    expect(server.output()).not.toContain("maintenance failed");
    expect(await database.select().from(schema.allianceMemberships)).toHaveLength(1);
    expect((await fetch(`${url}/health`)).status).toBe(200);

    server.child.kill("SIGTERM");
    expect(await server.exited).toBe(0);
}, 120_000);

it("finishes the arrival in progress and starts no other, which stays for the new pack", async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const kind = testKind({
        beforeApply: async () => {
            entered.resolve();
            await held.promise;
        },
    });
    const lines: Array<{ msg: string }> = [];
    const old = await startApp(await newPack(), {
        arrivalKinds: [kind],
        arrivalsPollMs: 20,
        logger: serverLogger({ write: (line: string) => void lines.push(JSON.parse(line)) }),
    });
    const bases: Array<string> = [];
    for (let count = 0; count < 2; count++) {
        const { headers } = await createAccount(old);
        const founded = await old.inject({ method: "POST", url: "/bases", headers });
        bases.push(founded.json<{ id: string }>().id);
    }
    // Both at once, so the first is in progress while the other is due.
    const dueAt = new Date();
    const [first, second] = await new PgUnitOfWork(database).run(async (repositories) => {
        await repositories.bases.lockByIds(bases);
        const ids: Array<string> = [];
        for (const [index, stage] of (["base", "scout"] as const).entries()) {
            const plan = testArrival({ stage, dueAt, baseIds: [bases[index]] });
            ids.push(await addArrival(repositories, plan));
        }
        return ids;
    });
    await entered.promise;

    await startApp(await newPack());
    await expect.poll(() => readiness(old), WAIT).toBe(503);
    held.resolve();
    await expect
        .poll(() => lines.map(({ msg }) => msg), WAIT)
        .toContain("arrivals stopped (PACK_OUTDATED)");

    expect(kind.applied).toEqual([first]);
    // No try of it counted, and no failure was noted.
    expect(await database.select().from(schema.arrivals)).toMatchObject([
        { id: second, tries: 0, failures: 0, failedAt: null },
    ]);
    expect(lines.filter(({ msg }) => msg.includes("failed"))).toEqual([]);
});

it("goes on while a new server waits for its turn, and after its pack was refused", async () => {
    const directory = await newPack();
    const old = await startApp(directory);
    const hash = await activeHash();
    const { version } = JSON.parse(await readFile(join(directory, "pack.json"), "utf8"));
    // The same version with another pack.json.
    const reused = await newPack();
    await writePackInfo(reused, { version, serverOnly: ["events.json"] });

    const turn = await database.$client.connect();
    await turn.query(`select pg_advisory_lock(${PACK_LOCK})`);
    let url = "";
    const refused = startApp(reused, {
        listen: async (app) => void (url = await app.listen({ host: "127.0.0.1", port: 0 })),
    }).catch((error: { code?: string }) => error.code);
    await expectSessions(
        database,
        "wait_event = 'advisory' and query like '%pg_advisory_lock(%'",
        1
    );
    await checksPass(hash);
    expect(await readiness(old)).toBe(200);
    await turn.query(`select pg_advisory_unlock(${PACK_LOCK})`);
    turn.release();

    expect(await refused).toBe("PACK_VERSION_REUSED");
    expect(url).not.toBe("");
    await expect(fetch(`${url}/health`)).rejects.toThrow();
    await checksPass(hash);
    expect(await readiness(old)).toBe(200);
    expect(await activeHash()).toBe(hash);
});

it("stays outdated when its pack becomes active again", async () => {
    const directory = await newPack();
    const old = await startApp(directory);
    const hash = await activeHash();
    await startApp(await newPack());
    await expect.poll(() => readiness(old), WAIT).toBe(503);

    const again = await startApp(directory, { allowPackDowngrade: true });

    expect(await activeHash()).toBe(hash);
    await checksPass(hash);
    expect(await readiness(again)).toBe(200);
    expect(await readiness(old)).toBe(503);
});

it("stays ready while the database can't answer, and notices once it can", async () => {
    const proxy = await startProxy(databaseUrl);
    const short = {
        connectionMs: 200,
        queryMs: 200,
        lockMs: 200,
        transactionMs: 200,
        idleTransactionMs: 200,
    };
    const old = await startApp(fixturePack, { databaseUrl: proxy.url, databaseLimits: short });
    const hash = await activeHash();
    await checksPass(hash);

    proxy.freeze();
    // The first one hangs until it is given up, the next ones find no connection.
    await vi.waitUntil(() => failed() >= 2, WAIT);
    expect(await readiness(old)).toBe(200);

    await startApp(await newPack());
    await vi.waitUntil(() => failed() >= 4, WAIT);
    expect(await readiness(old)).toBe(200);

    proxy.cut();
    await expect.poll(() => readiness(old), WAIT).toBe(503);
});
