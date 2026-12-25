import { rm } from "node:fs/promises";

import { addMilliseconds, addSeconds, RetryWork } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { refuseWork } from "../src/background/refuse-work.js";
import { serverLogger } from "../src/log/server-logger.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { copyFixturePack, fixturePack } from "./content-packs.js";
import { eventFreezer } from "./event-freezer.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    insertOldRows,
    startPostgres,
    WAIT,
} from "./test-database.js";

/** How many checks of each pack have ended, by its hash. */
const checks = vi.hoisted(() => new Map<string, number>());

/** Real, but counts each check of the active pack. */
vi.mock(import("@4x-engine/persistence"), async (importOriginal) => {
    const persistence = await importOriginal();
    return {
        ...persistence,
        openActivePackCheck: (...args: Parameters<typeof persistence.openActivePackCheck>) => {
            const [, hash] = args;
            const check = persistence.openActivePackCheck(...args);
            const ask = () =>
                check.ask().finally(() => checks.set(hash, (checks.get(hash) ?? 0) + 1));

            return { ...check, ask };
        },
    };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Short, so that a test waits little for a server to notice. */
const CHECK_MS = 20;
const DAY_MS = 86_400_000;

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000, connectionMs: 50_000 };

const WRONG = /^this server's clock is [\d.]+ seconds (ahead of|behind) the database's clock: /;
const RIGHT = /^this server's clock is right again/;
const ENDED = / (stopped \(CLOCK_WRONG\)|complete)$/;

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

/**
 * A server that checks its pack and its clock often, closed when the test ends. The test sets its
 * clock with `clock.aheadMs`, from the real one, which the database has too.
 */
async function startServer(
    config: Partial<AppConfig> = {},
    clock = { aheadMs: 0 },
    receipts?: FakeReceiptProvider
) {
    const lines: Array<{ msg: string }> = [];
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir: fixturePack,
            authSecret: "test",
            packActiveCheckMs: CHECK_MS,
            maxClockDifferenceMs: 2500,
            clock: { now: () => addMilliseconds(new Date(), clock.aheadMs) },
            logger: serverLogger({ write: (line: string) => void lines.push(JSON.parse(line)) }),
            ...config,
        },
        receipts
    );
    onTestFinished(() => app.close());
    const messages = () => lines.map(({ msg }) => msg);

    return {
        app,
        clock,
        messages,
        /** What it said of its clock. */
        clockLines: () => messages().filter((msg) => WRONG.test(msg) || RIGHT.test(msg)),
    };
}

async function newPack(): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));

    return directory;
}

const readiness = async (app: FastifyInstance) =>
    (await app.inject({ method: "GET", url: "/ready" })).statusCode;

async function activeHash(): Promise<string> {
    const rows = await database.select().from(schema.packVersions);

    return rows.filter(({ active }) => active).map(({ hash }) => hash)[0];
}

/** Waits until servers on the active pack have ended `count` more checks than now. */
async function checksPass(count = 5) {
    const hash = await activeHash();
    const target = (checks.get(hash) ?? 0) + count;
    await vi.waitUntil(() => (checks.get(hash) ?? 0) >= target, WAIT);
}

async function foundBase(app: FastifyInstance): Promise<string> {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return founded.json<{ id: string }>().id;
}

/** Adds an arrival of the test kind for each of the bases, all in one transaction. */
const addArrivals = (dueAt: Date, ...baseIds: Array<string>) =>
    new PgUnitOfWork(database).run(async (repositories) => {
        await repositories.bases.lockByIds(baseIds);
        const ids: Array<string> = [];
        for (const [index, baseId] of baseIds.entries()) {
            const stage = index === 0 ? "base" : "scout";
            ids.push(
                await addArrival(repositories, testArrival({ stage, dueAt, baseIds: [baseId] }))
            );
        }
        return ids;
    });

it.each([
    ["ahead", DAY_MS],
    ["behind", -DAY_MS],
])("does nothing while its clock is a day %s, and goes on once it is right", async (_, aheadMs) => {
    const kind = testKind();
    const { app, clock, messages, clockLines } = await startServer({
        arrivalKinds: [kind],
        arrivalsPollMs: CHECK_MS,
        eventFreezePollMs: CHECK_MS,
        pruneIntervalMs: CHECK_MS,
    });
    const baseId = await foundBase(app);
    const { headers } = await createAccount(app);
    const basesBefore = await database.select().from(schema.bases);
    const keysBefore = await database.select().from(schema.actionKeys);

    clock.aheadMs = aheadMs;
    await expect.poll(() => readiness(app), WAIT).toBe(503);

    const request = {
        method: "POST",
        url: "/bases",
        headers: { ...headers, "idempotency-key": crypto.randomUUID() },
        payload: {},
    } as const;
    const refused = await app.inject(request);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("1");
    expect(refused.json()).toMatchObject({ error: "CLOCK_WRONG" });
    for (const url of ["/accounts/me", "/nowhere", "/ready", `/bases/${baseId}`]) {
        const answer = await app.inject({ method: "GET", url });
        expect([answer.statusCode, answer.json().error]).toEqual([503, "CLOCK_WRONG"]);
    }
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);

    // Due by either clock, and only by one that is ahead.
    const [due] = await addArrivals(new Date(), baseId);
    const [later] = await addArrivals(addSeconds(new Date(), 3600), baseId);
    const quietFrom = messages().length;
    await checksPass();
    expect(kind.applied).toEqual([]);
    // A pass in progress at the pause may still say how it ended, once, and no other pass runs.
    const said = messages().slice(quietFrom);
    expect(said).toEqual([...new Set(said)]);
    expect(said.filter((msg) => !ENDED.test(msg))).toEqual([]);
    expect(await database.select().from(schema.bases)).toEqual(basesBefore);
    expect(await database.select().from(schema.actionKeys)).toEqual(keysBefore);
    expect(clockLines()).toEqual([expect.stringMatching(WRONG)]);

    clock.aheadMs = 0;
    await expect.poll(() => readiness(app), WAIT).toBe(200);
    expect((await app.inject(request)).statusCode).toBe(201);
    // Once its transaction has committed: the kind notes it before that.
    await expect
        .poll(() => database.select().from(schema.arrivals), WAIT)
        .toMatchObject([{ id: later, tries: 0, failures: 0 }]);
    expect(kind.applied).toEqual([due]);
    await vi.waitUntil(() => messages().at(-1) === "maintenance complete", WAIT);
    await checksPass();
    expect(clockLines()).toEqual([expect.stringMatching(WRONG), expect.stringMatching(RIGHT)]);
    expect(messages().filter((msg) => msg.includes("failed"))).toEqual([]);
});

it.each([2000, -2000])("works while its clock is %d ms ahead", async (aheadMs) => {
    const kind = testKind();
    const { app, clockLines } = await startServer(
        { arrivalKinds: [kind], arrivalsPollMs: CHECK_MS },
        { aheadMs }
    );

    const baseId = await foundBase(app);
    await checksPass();
    expect(await readiness(app)).toBe(200);
    // Due by both clocks.
    const [arrival] = await addArrivals(addSeconds(new Date(), -5), baseId);
    await vi.waitUntil(() => kind.applied.length > 0, WAIT);

    expect(kind.applied).toEqual([arrival]);
    expect(clockLines()).toEqual([]);
});

it("compares no clocks without a limit", async () => {
    const { app, clockLines } = await startServer(
        { maxClockDifferenceMs: undefined },
        { aheadMs: DAY_MS }
    );

    await foundBase(app);
    await checksPass();
    expect(await readiness(app)).toBe(200);
    expect(clockLines()).toEqual([]);
});

it.each([DAY_MS, -DAY_MS])(
    "saves nothing when it starts with its clock %d ms ahead, and leaves the others as they are",
    async (aheadMs) => {
        const listen = vi.fn(async () => {});
        const wrong = { contentPackDir: await newPack(), listen };
        await expect(startServer(wrong, { aheadMs })).rejects.toMatchObject({
            code: "CLOCK_WRONG",
        });
        expect(await database.select().from(schema.worlds)).toEqual([]);
        expect(await database.select().from(schema.packVersions)).toEqual([]);

        const other = await startServer();
        const hash = await activeHash();
        await expect(startServer(wrong, { aheadMs })).rejects.toMatchObject({
            code: "CLOCK_WRONG",
        });

        expect(listen).not.toHaveBeenCalled();
        await checksPass();
        expect(await activeHash()).toBe(hash);
        expect(await readiness(other.app)).toBe(200);
    }
);

it("doesn't outdate the others when its clock goes wrong while it starts", async () => {
    const other = await startServer();
    const hash = await activeHash();
    const clock = { aheadMs: 0 };

    const starting = startServer(
        { contentPackDir: await newPack(), listen: async () => void (clock.aheadMs = DAY_MS) },
        clock
    );

    await expect(starting).rejects.toMatchObject({ code: "CLOCK_WRONG" });
    expect(await database.select().from(schema.packVersions)).toHaveLength(1);
    await checksPass();
    expect(await activeHash()).toBe(hash);
    expect(await readiness(other.app)).toBe(200);
});

it("exits with 1 when its clock is wrong at the start", async () => {
    // The process has a clock of its own, a day ahead of the machine's.
    const aheadClock = `
        globalThis.Date = class extends Date {
            constructor(...parts) { super(...(parts.length ? parts : [Date.now() + ${DAY_MS}])); }
        };`;
    const server = spawnServer(databaseUrl, {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(aheadClock)}`,
    });

    expect(await server.exited).toBe(1);
    expect(server.output()).toMatch(/this server's clock is 86\d{3}(\.\d)? seconds ahead of/);
    expect(await database.select().from(schema.packVersions)).toEqual([]);
}, 120_000);

it("takes a slow answer neither for a wrong clock nor for a right one", async () => {
    const maxClockDifferenceMs = 200;
    const right = await startServer({ maxClockDifferenceMs, databaseLimits: PATIENT });
    const wrong = await startServer({ maxClockDifferenceMs, databaseLimits: PATIENT });
    wrong.clock.aheadMs = 400;
    await expect.poll(() => readiness(wrong.app), WAIT).toBe(503);

    // Every check of either server waits for the lock, longer than the clocks may differ. The
    // database then reads its clock at the end of the wait.
    const slowAnswer = async () => {
        await database.transaction(async (transaction) => {
            await transaction.execute("lock table pack_versions in access exclusive mode");
            await expectSessions(database, "wait_event_type = 'Lock'", 2);
            const from = performance.now();
            await vi.waitUntil(() => performance.now() - from > 4 * maxClockDifferenceMs, WAIT);
        });
    };
    const linesBefore = wrong.clockLines();
    await slowAnswer();
    await checksPass(4);
    await slowAnswer();
    await checksPass(4);

    expect(right.clockLines()).toEqual([]);
    expect(await readiness(right.app)).toBe(200);
    expect(wrong.clockLines()).toEqual(linesBefore);
    expect(await readiness(wrong.app)).toBe(503);
});

it("finishes the arrival in progress, and starts the next only once its clock is right", async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const kind = testKind({
        beforeApply: async () => {
            entered.resolve();
            await held.promise;
        },
    });
    const { app, clock, messages } = await startServer({
        arrivalKinds: [kind],
        arrivalsPollMs: CHECK_MS,
    });
    const [first, second] = await addArrivals(
        new Date(),
        await foundBase(app),
        await foundBase(app)
    );
    await entered.promise;

    clock.aheadMs = DAY_MS;
    await expect.poll(() => readiness(app), WAIT).toBe(503);
    held.resolve();
    await expect.poll(messages, WAIT).toContain("arrivals stopped (CLOCK_WRONG)");
    await checksPass();
    expect(kind.applied).toEqual([first]);
    expect(await database.select().from(schema.arrivals)).toMatchObject([
        { id: second, tries: 0, failures: 0, failedAt: null },
    ]);

    clock.aheadMs = 0;
    await vi.waitUntil(() => kind.applied.length > 1, WAIT);
    expect(kind.applied).toEqual([first, second]);
    expect(messages().filter((msg) => msg.includes("failed"))).toEqual([]);
});

it("cuts an operator's pass short, also when the clock is right before its step ends", async () => {
    const { app, clock } = await startServer({
        maintenanceToken: "maintenance",
        databaseLimits: PATIENT,
    });
    const baseId = await foundBase(app);
    const prune = () =>
        app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
    // The pass sees these rows only once its step can go on.
    const { pass } = await database.transaction(async (transaction) => {
        await transaction.execute("lock table spawn_arrivals in access exclusive mode");
        await insertOldRows(transaction, baseId);
        const answer = prune();
        await expectSessions(database, "wait_event_type = 'Lock'", 1);

        clock.aheadMs = -DAY_MS;
        await expect.poll(() => readiness(app), WAIT).toBe(503);
        clock.aheadMs = 0;
        await expect.poll(() => readiness(app), WAIT).toBe(200);

        // In an object, or the transaction would wait for it.
        return { pass: answer };
    });

    expect((await pass).json()).toMatchObject({ error: "CLOCK_WRONG" });
    expect(await database.select().from(schema.allianceMemberships)).toHaveLength(1);
    expect((await prune()).statusCode).toBe(200);
    expect(await database.select().from(schema.allianceMemberships)).toEqual([]);
});

it("stays outdated when its clock is right again", async () => {
    const { app, clock, clockLines } = await startServer();
    clock.aheadMs = DAY_MS;
    await expect.poll(() => readiness(app), WAIT).toBe(503);

    await startServer({ contentPackDir: await newPack() });
    const reason = async () => (await app.inject({ method: "GET", url: "/ready" })).json().error;
    await expect.poll(reason, WAIT).toBe("PACK_OUTDATED");
    clock.aheadMs = 0;
    await checksPass();

    expect(await reason()).toBe("PACK_OUTDATED");
    expect(clockLines()).toEqual([expect.stringMatching(WRONG)]);
});

/** An operator's pass. */
const prune = (app: FastifyInstance) =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

/** Runs `statement` in a transaction of its own, and keeps its locks until `release`. */
function hold(statement: string) {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const done = database.transaction(async (transaction) => {
        await transaction.execute(statement);
        held.resolve();
        await release.promise;
    });

    return { held: held.promise, release: () => (release.resolve(), done) };
}

it("starts no step that waited through a pause, with a time of the wrong clock", async () => {
    const { app, clock } = await startServer({
        maintenanceToken: "maintenance",
        databaseLimits: PATIENT,
    });
    await foundBase(app);
    const keys = await database.select().from(schema.actionKeys);
    expect(keys).toHaveLength(1);
    const waiting = (count: number) => expectSessions(database, "wait_event_type = 'Lock'", count);

    // Nothing notices the clock while the check waits, and the pass gets to its step of reports.
    const reports = hold("lock table reports in access exclusive mode");
    await reports.held;
    const check = hold("lock table pack_versions in access exclusive mode");
    await check.held;
    await waiting(1);
    clock.aheadMs = 2 * DAY_MS;
    const pass = prune(app);
    await waiting(2);
    // Its next step, the keys older than a day, then waits for the work lock.
    const alone = hold("select pg_advisory_xact_lock(4000000001)");
    await waiting(3);
    await reports.release();
    await alone.held;
    await waiting(2);

    await check.release();
    await expect.poll(() => readiness(app), WAIT).toBe(503);
    clock.aheadMs = 0;
    await expect.poll(() => readiness(app), WAIT).toBe(200);
    await alone.release();

    expect((await pass).json()).toMatchObject({ error: "CLOCK_WRONG" });
    expect(await database.select().from(schema.actionKeys)).toEqual(keys);
});

it.each(["waits for its first step", "starts over"])(
    "notes no failure of an arrival that %s all through a pause",
    async (how) => {
        const entered = Promise.withResolvers<void>();
        const go = Promise.withResolvers<void>();
        let startsOver = how === "starts over";
        const kind = testKind({
            beforeApply: async () => {
                entered.resolve();
                await go.promise;
                if (startsOver) {
                    startsOver = false;
                    throw new RetryWork();
                }
            },
        });
        const { app, clock, messages } = await startServer({
            arrivalKinds: [kind],
            arrivalsPollMs: CHECK_MS,
            databaseLimits: PATIENT,
        });
        const baseIds = [await foundBase(app), await foundBase(app)];
        const arrivals = await addArrivals(new Date(), ...baseIds);
        await entered.promise;

        // The next unit of work, the second arrival's or the first's again, waits for this lock.
        const alone = hold("select pg_advisory_xact_lock(4000000001)");
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        go.resolve();
        await alone.held;
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        clock.aheadMs = DAY_MS;
        await expect.poll(() => readiness(app), WAIT).toBe(503);
        clock.aheadMs = 0;
        await expect.poll(() => readiness(app), WAIT).toBe(200);
        await alone.release();

        await vi.waitUntil(() => kind.applied.length === 2, WAIT);
        expect(kind.applied).toEqual(arrivals);
        expect(messages()).toContain("arrivals stopped (CLOCK_WRONG)");
        expect(messages().filter((msg) => msg.includes("fail"))).toEqual([]);
    }
);

it("freezes no ranking that was due only by the wrong clock, also when a season closes", async () => {
    const { app, clock } = await startServer({ adminToken: "admin" });
    const opened = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        payload: {
            templateId: "gather-sprint",
            startsAt: addSeconds(new Date(), 60).toISOString(),
        },
    });
    expect(opened.statusCode).toBe(201);
    const work = new PgUnitOfWork(database);
    const windowId = opened.json<{ id: string }>().id;
    const windows = await work.run(({ events }) => events.windowsByIds([windowId]));
    // As the closing of a season does, which gets no signal: it finds the window due first, and
    // `onUnit` runs as each of its units of work starts.
    const freeze = (onUnit: () => void) => {
        clock.aheadMs = DAY_MS;
        const freezer = eventFreezer(
            loadContentPack(fixturePack),
            { now: () => addMilliseconds(new Date(), clock.aheadMs) },
            refuseWork(work, () => {
                onUnit();
                return undefined;
            })
        );
        return freezer.freezeWindows(windows);
    };

    expect(await freeze(() => (clock.aheadMs = 0))).toMatchObject([{ windowId }]);
    expect(await freeze(() => {})).toEqual([]);
});

it.each(["before", "after"])(
    "dates no store's answer that comes %s the pause ends by the wrong clock",
    async (when) => {
        const asked = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        const receipts = new FakeReceiptProvider();
        const listVoided = vi.spyOn(receipts, "listVoided").mockImplementationOnce(async () => {
            asked.resolve();
            await answer.promise;
            return [];
        });
        const { app, clock } = await startServer(
            { receiptsFake: true, maintenanceToken: "maintenance", databaseLimits: PATIENT },
            undefined,
            receipts
        );

        // The pass asks the store before anything notices the clock, and the pause cuts it short.
        const check = hold("lock table pack_versions in access exclusive mode");
        await check.held;
        clock.aheadMs = DAY_MS;
        const cutShort = prune(app);
        await asked.promise;
        await check.release();
        expect((await cutShort).json()).toMatchObject({ error: "CLOCK_WRONG" });
        if (when === "before") {
            answer.resolve();
        }
        clock.aheadMs = 0;
        await expect.poll(() => readiness(app), WAIT).toBe(200);

        // Waits for the question in progress, if there is one, instead of asking another.
        const next = prune(app);
        answer.resolve();
        expect((await next).statusCode).toBe(200);
        // Refunded today: a cursor of tomorrow would pass over it for good.
        receipts.void("refunded-today", new Date());
        expect((await prune(app)).statusCode).toBe(200);
        expect(await database.select().from(schema.unmatchedReceiptVoids)).toMatchObject([
            { transactionId: "refunded-today" },
        ]);
        // From the saved cursor, of which there was none, not from a date that nobody knows.
        expect(listVoided.mock.calls[1][0]).toBeNull();
    }
);
