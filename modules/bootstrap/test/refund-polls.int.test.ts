import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import {
    createServices,
    DEFAULT_FREEZE_DELAY_MS,
    DomainEventBus,
    RefundReadings,
    type ReversedPurchase,
    type ServiceDependencies,
} from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    foundBase,
    MS_PER_HOUR,
    type ContentPack,
    type ReceiptProvider,
    type VoidedReceipt,
} from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { GooglePlayReceiptProvider } from "../src/receipt/google-play-receipt-provider.js";
import { addArrival, testArrival } from "./arrival-kinds.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { startGooglePlayStub } from "./google-play-stub.js";
import { createApp, TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const MARGIN_MS = 24 * MS_PER_HOUR;
/** Long enough for a store that answers at once, on a busy machine too. */
const PATIENCE_MS = 1000;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let pack: ContentPack;
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    await writeFile(
        join(packDir, "products.json"),
        JSON.stringify([{ id: "pack", reward: { resources: { alpha: 5 } } }])
    );
    await writeFile(
        join(packDir, "events.json"),
        JSON.stringify([
            {
                id: "spending",
                durationSeconds: 3600,
                rules: [{ on: "receipt.granted", points: 20 }],
            },
            {
                id: "gathering",
                durationSeconds: 3600,
                rules: [{ on: "unit.trained", points: 1 }],
            },
        ])
    );
    pack = loadContentPack(packDir);
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    if (packDir) {
        await rm(packDir, { recursive: true, force: true });
    }
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, start);
    now = start;
});

type RefundAnswer = ReturnType<ReceiptProvider["listVoided"]>;

/** A store whose answers a test gives when it wants to, or as the fake one's by default. */
class TestStore extends FakeReceiptProvider {
    readonly asked: Array<Date | null> = [];
    answer?: () => RefundAnswer;

    override listVoided(since: Date | null): RefundAnswer {
        this.asked.push(since);
        return this.answer ? this.answer() : super.listVoided(since);
    }
}

/** A server with the stores "slow", asked first, and "good". */
function startServer(changes: Partial<ServiceDependencies> = {}) {
    const slow = new TestStore();
    const good = new TestStore();
    const polled: Array<[string, unknown]> = [];
    const reversed: Array<ReversedPurchase> = [];
    const services = createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        receiptProviders: new Map([
            ["slow", slow],
            ["good", good],
        ]),
        refundPolls: {
            patienceMs: PATIENCE_MS,
            onPolled: (name, error) => polled.push([name, error]),
            onReversed: (receipt) => reversed.push(receipt),
        },
        ...changes,
    });

    return { ...services, slow, good, polled, reversed };
}

type Server = ReturnType<typeof startServer>;

/** The same, but the answers of "slow" are of its test environment, which is asked by itself. */
function startSandboxServer(changes: Partial<ServiceDependencies> = {}) {
    const slow = new TestStore();
    const provider: ReceiptProvider = {
        verify: (receipt, accountId) => slow.verify(receipt, accountId),
        listVoided: async () => [],
        listSandboxVoided: (since) => slow.listVoided(since),
    };

    return {
        ...startServer({ receiptProviders: new Map([["slow", provider]]), ...changes }),
        slow,
    };
}

/** A new player with a base, who can buy. */
async function player(server: Server, x = 0) {
    const { accountId } = await server.accounts.createAccount();
    const [{ id: homeWorldId }] = await database.select().from(schema.worlds);
    const base = foundBase(
        pack,
        { id: randomUUID(), accountId, homeWorldId, position: { x, y: 0 } },
        start
    );
    await new PgUnitOfWork(database).run(({ bases }) => bases.insert(base));
    const buy = (provider: string, transactionId: string, environment?: string) =>
        server.receipts.grant(accountId, base.id, {
            provider,
            receipt: { transactionId, productId: "pack", environment },
        });

    return { accountId, baseId: base.id, buy };
}

/** Adds an arrival of the base that no server knows the kind of: its refunds are left for later. */
const hold = (baseId: string, dueAt: Date) =>
    new PgUnitOfWork(database).run((repositories) =>
        addArrival(repositories, testArrival({ kind: "newer", dueAt, baseIds: [baseId] }))
    );

/** A purchase of a new player at each of the stores. */
async function buyAtBoth(server: Server) {
    const { buy } = await player(server);
    await buy("slow", "order");
    await buy("good", "order");
}

async function statuses() {
    const rows = await database.select().from(schema.receipts);
    return Object.fromEntries(rows.map(({ provider, status }) => [provider, status]));
}

/** Up to when the store's refunds were read. */
const cursorOf = async (provider: string) =>
    (await new PgUnitOfWork(database).run(({ receipts }) => receipts.voidCursor(provider)))
        ?.through ?? null;

/** What another server does last with an answer of the store that covers all up to `through`. */
const moveCursor = (provider: string, through: Date) =>
    new PgUnitOfWork(database).run(async ({ receipts }) =>
        receipts.advanceVoidCursor(provider, await receipts.voidCursor(provider), through)
    );

it("reads the other stores and does the rest when one fails, and asks it for the same again", async () => {
    const server = startServer();
    await buyAtBoth(server);
    now = addSeconds(start, 60);
    server.slow.void("order", now);
    server.good.void("order", now);
    const outage = new Error("HTTP 500");
    server.slow.answer = () => Promise.reject(outage);

    const failed = await server.maintenance.run(MARGIN_MS);

    expect(failed).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: ["slow"],
        skippedSteps: 0,
    });
    expect(server.polled).toEqual([
        ["slow", outage],
        ["good", undefined],
    ]);
    expect(await statuses()).toEqual({ slow: "granted", good: "voided" });
    expect([await cursorOf("slow"), await cursorOf("good")]).toEqual([null, now]);

    server.slow.answer = undefined;
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    expect(server.slow.asked).toEqual([null, null]);
    expect(await statuses()).toEqual({ slow: "voided", good: "voided" });
});

it("goes on without a store that is slow, and uses its answer once it is there", async () => {
    const server = startServer();
    await buyAtBoth(server);
    now = addSeconds(start, 60);
    const askedAt = now;
    server.good.void("order", now);
    const { promise, resolve } = Promise.withResolvers<Array<VoidedReceipt>>();
    server.slow.answer = () => promise;

    for (const refundedReceipts of [1, 0, 0]) {
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            refundedReceipts,
            failedRefundPolls: ["slow"],
        });
        now = addSeconds(now, 60);
    }
    // It was asked once, however many passes came meanwhile.
    expect(server.slow.asked).toEqual([null]);
    expect(await cursorOf("slow")).toBeNull();

    resolve([{ transactionId: "order", voidedAt: askedAt }]);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    // Up to when it was asked, not to when it answered.
    expect(await cursorOf("slow")).toEqual(askedAt);
    expect(await statuses()).toEqual({ slow: "voided", good: "voided" });
});

it.each(["old", "failed"])("asks again when the answer to an earlier pass is %s", async (kind) => {
    const server = startServer();
    await buyAtBoth(server);
    now = addSeconds(start, 60);
    const askedAt = now;
    const { promise, resolve, reject } = Promise.withResolvers<Array<VoidedReceipt>>();
    server.slow.answer = () => promise;
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });

    server.slow.answer = undefined;
    server.slow.void("order", askedAt);
    if (kind === "old") {
        now = addSeconds(now, 3600);
        resolve([]);
    } else {
        reject(new Error("HTTP 500"));
    }

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    expect(server.slow.asked).toEqual([null, kind === "old" ? askedAt : null]);
    expect(await cursorOf("slow")).toEqual(now);
});

it.each(["maintenance", "the freeze"])(
    "%s freezes other rankings while one that scores purchases waits for a store",
    async (pass) => {
        const server = startServer();
        await buyAtBoth(server);
        const windows = ["spending", "gathering"].map((templateId) => ({
            id: randomUUID(),
            templateId,
            startsAt: start,
            endsAt: addSeconds(start, 3600),
            createdAt: start,
        }));
        await database.insert(schema.eventWindows).values(windows);
        const freeze = () =>
            pass === "maintenance"
                ? server.maintenance.run(MARGIN_MS)
                : server.freezer.freezeDue({ sweep: true });
        now = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
        server.slow.answer = () => Promise.reject(new Error("HTTP 500"));

        expect(await freeze()).toMatchObject({ frozenWindows: 1, waitingWindows: 1 });
        // One question, also when the freeze comes after maintenance has asked.
        expect(server.slow.asked).toHaveLength(1);
        server.slow.answer = undefined;
        expect(await freeze()).toMatchObject({ frozenWindows: 1, waitingWindows: 0 });
    }
);

it("reads a history that takes several passes, one question at a time", async () => {
    const server = startServer();
    await buyAtBoth(server);
    const askedAt = [addSeconds(start, 60), addSeconds(start, 3600)];
    const answers = askedAt.map(() => Promise.withResolvers<Array<VoidedReceipt>>());
    server.slow.answer = () => answers[server.slow.asked.length - 1].promise;

    now = askedAt[0];
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });
    now = addSeconds(now, 1800);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });
    expect(server.slow.asked).toEqual([null]);
    answers[0].resolve([{ transactionId: "order", voidedAt: askedAt[0] }]);

    // The history is here, but what the store told since is slow as well.
    now = askedAt[1];
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });
    expect(server.slow.asked).toEqual([null, askedAt[0]]);
    expect(await statuses()).toMatchObject({ slow: "granted" });
    answers[1].resolve([]);

    now = addSeconds(now, 60);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    expect(server.slow.asked).toHaveLength(2);
    expect(await cursorOf("slow")).toEqual(askedAt[1]);
    expect(await statuses()).toMatchObject({ slow: "voided" });
});

it("keeps a history it has read when the question after it fails", async () => {
    const server = startServer();
    await buyAtBoth(server);
    const askedAt = addSeconds(start, 60);
    now = askedAt;
    const { promise, resolve } = Promise.withResolvers<Array<VoidedReceipt>>();
    server.slow.answer = () => promise;
    await server.maintenance.run(MARGIN_MS);
    resolve([{ transactionId: "order", voidedAt: askedAt }]);
    now = addSeconds(now, 3600);
    server.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });

    server.slow.answer = async () => [];
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ refundedReceipts: 1 });
    expect(server.slow.asked).toEqual([null, askedAt, askedAt]);
});

it("uses no answer that got old before the pass had it, until the store told the rest", async () => {
    const server = startServer();
    await buyAtBoth(server);
    const askedAt = addSeconds(start, 60);
    now = askedAt;
    server.slow.answer = async () => {
        now = addSeconds(askedAt, 3600);
        return [{ transactionId: "order", voidedAt: askedAt }];
    };
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 0,
        failedRefundPolls: ["slow"],
    });
    expect(await cursorOf("slow")).toBeNull();

    server.slow.answer = async () => [];
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    expect(server.slow.asked).toEqual([null, askedAt]);
});

it.each([
    ["just now", 0, ["slow"]],
    ["long ago", 3600, ["slow"]],
])(
    "drops the rest of an answer when another server moves the cursor, to %s",
    async (_name, secondsAgo, failedRefundPolls) => {
        const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
        const server = startServer({ unitOfWork });
        now = addSeconds(start, 2 * 3600);
        const movedTo = addSeconds(now, -secondsAgo);
        server.slow.answer = async () =>
            ["1", "2", "3"].map((transactionId) => ({ transactionId, voidedAt: start }));
        const runAlone = unitOfWork.runAlone.bind(unitOfWork);
        let voided = 0;
        vi.spyOn(unitOfWork, "runAlone").mockImplementation(async (work) => {
            voided += 1;
            if (voided === 2) {
                await moveCursor("slow", movedTo);
            }
            return runAlone(work);
        });

        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls });
        const saved = await database.select().from(schema.unmatchedReceiptVoids);
        expect(saved.map(({ transactionId }) => transactionId)).toEqual(["1"]);
        expect(await cursorOf("slow")).toEqual(movedTo);

        // Asked again, from where the other one got to.
        await server.maintenance.run(MARGIN_MS);
        expect(server.slow.asked).toEqual([null, movedTo]);
        expect(await database.$count(schema.unmatchedReceiptVoids)).toBe(3);
    }
);

it("asks a store once for two passes of one server at the same time", async () => {
    const readings = new RefundReadings();
    const loop = startServer({ refundPolls: { patienceMs: PATIENCE_MS, readings } });
    const route = startServer({ refundPolls: { patienceMs: PATIENCE_MS, readings } });
    for (const { slow } of [loop, route]) {
        slow.answer = () => new Promise(() => {});
    }

    await Promise.all([loop.maintenance.run(MARGIN_MS), route.maintenance.run(MARGIN_MS)]);
    await route.maintenance.run(MARGIN_MS);

    expect(loop.slow.asked.length + route.slow.asked.length).toBe(1);
});

it("doesn't start to wait when the server stops while the last store is asked", async () => {
    const server = startServer({ refundPolls: { patienceMs: 20_000 } });
    const stopping = new AbortController();
    const reason = new Error("stopping");
    server.slow.answer = () => new Promise(() => {});
    server.good.answer = () => {
        stopping.abort(reason);
        return new Promise(() => {});
    };
    const startedAt = performance.now();

    await expect(server.maintenance.run(MARGIN_MS, stopping.signal)).rejects.toBe(reason);
    expect(performance.now() - startedAt).toBeLessThan(5000);
});

it("waits for all slow stores together, and no longer once the server stops", async () => {
    const server = startServer({ refundPolls: { patienceMs: 3000 } });
    server.slow.answer = () => new Promise(() => {});
    server.good.answer = () => new Promise(() => {});
    const startedAt = performance.now();
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        failedRefundPolls: ["slow", "good"],
    });
    expect(performance.now() - startedAt).toBeLessThan(6000);

    const patient = startServer({ refundPolls: { patienceMs: 40_000 } });
    patient.slow.answer = () => new Promise(() => {});
    patient.good.answer = () => new Promise(() => {});
    const stopping = new AbortController();
    const reason = new Error("stopping");
    const pass = patient.maintenance
        .run(MARGIN_MS, stopping.signal)
        .catch((error: unknown) => error);
    await expect.poll(() => patient.good.asked.length, WAIT).toBe(1);

    const stoppedAt = performance.now();
    stopping.abort(reason);

    expect(await pass).toBe(reason);
    expect(performance.now() - stoppedAt).toBeLessThan(5000);
});

it("grants a purchase whose refund the store took back before it was granted", async () => {
    const server = startServer();
    const { buy } = await player(server);
    now = addSeconds(start, 60);
    server.good.void("order", now);
    await server.maintenance.run(MARGIN_MS);
    await expect(buy("good", "order")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });

    server.good.answer = async () => [{ transactionId: "order", reversedAt: now }];
    await server.maintenance.run(MARGIN_MS);

    expect(await buy("good", "order")).toMatchObject({ status: "granted" });
    // The store goes on listing it for a while.
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ refundedReceipts: 0 });
    expect(await statuses()).toEqual({ good: "granted" });
    expect(server.reversed).toEqual([]);
});

it("tells of a purchase that is paid after all once its goods are gone", async () => {
    const server = startServer();
    const { buy, accountId } = await player(server);
    await buy("good", "order");
    now = addSeconds(start, 60);
    server.good.void("order", now);
    await server.maintenance.run(MARGIN_MS);

    server.good.answer = async () => [{ transactionId: "order", reversedAt: now }];
    await server.maintenance.run(MARGIN_MS);

    expect(server.reversed).toMatchObject([
        { provider: "good", transactionId: "order", accountId },
    ]);
    expect(await statuses()).toEqual({ good: "voided" });
});

it("lists known voids again without stopping other work", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const alone = vi.spyOn(unitOfWork, "runAlone");
    const server = startServer({ unitOfWork });
    const { buy } = await player(server);
    await buy("good", "granted");
    now = addSeconds(start, 60);
    const voids = ["granted", "never seen"].map((transactionId) => ({
        transactionId,
        voidedAt: now,
    }));
    server.good.answer = async () => voids;

    await server.maintenance.run(MARGIN_MS);
    expect(alone).toHaveBeenCalledTimes(2);
    await server.maintenance.run(MARGIN_MS);

    expect(alone).toHaveBeenCalledTimes(2);
    expect(await database.$count(schema.unmatchedReceiptVoids)).toBe(1);
});

it("reads a store's sandbox by itself, and lets no ranking wait for it", async () => {
    const store = new TestStore();
    const sandbox = new TestStore();
    const provider: ReceiptProvider = {
        verify: (receipt, accountId) => store.verify(receipt, accountId),
        listVoided: (since) => store.listVoided(since),
        listSandboxVoided: (since) => sandbox.listVoided(since),
    };
    const server = startServer({ receiptProviders: new Map([["store", provider]]) });
    const { buy, accountId } = await player(server);
    await buy("store", "paid", "production");
    await buy("store", "tested");
    await database.insert(schema.eventWindows).values({
        id: randomUUID(),
        templateId: "spending",
        startsAt: start,
        endsAt: addSeconds(start, 3600),
        createdAt: start,
    });
    now = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
    store.void("paid", now);
    sandbox.answer = () => Promise.reject(new Error("HTTP 500"));

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: ["store:sandbox"],
        frozenWindows: 1,
    });
    expect([await cursorOf("store"), await cursorOf("store:sandbox")]).toEqual([now, null]);

    sandbox.answer = undefined;
    sandbox.void("tested", now);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        failedRefundPolls: [],
    });
    expect(await cursorOf("store:sandbox")).toEqual(now);
    const account = await new PgUnitOfWork(database).run(({ accounts }) =>
        accounts.findById(accountId)
    );
    expect(account).toMatchObject({ refundCount: 1 });
});

it("takes nothing back by an answer that is older than one another server has used", async () => {
    const [late, server] = [startServer(), startServer()];
    const { buy, accountId } = await player(server);
    now = addSeconds(start, 60);
    const refundedAt = now;
    // The store says "refunded", but so slowly that the pass goes on without its answer.
    const { promise, resolve } = Promise.withResolvers<Array<VoidedReceipt>>();
    late.slow.answer = () => promise;
    expect(await late.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });
    resolve([{ transactionId: "order", voidedAt: refundedAt }]);

    // The other server hears of the refund, and a day later that the store took it back.
    server.slow.void("order", refundedAt);
    await server.maintenance.run(MARGIN_MS);
    now = addSeconds(now, 24 * 3600);
    server.slow.answer = async () => [{ transactionId: "order", reversedAt: now }];
    await server.maintenance.run(MARGIN_MS);
    expect(await buy("slow", "order")).toMatchObject({ status: "granted" });

    // Two weeks on, no store lists either any more.
    now = addSeconds(now, 14 * 24 * 3600);
    late.slow.answer = async () => [];
    server.slow.answer = async () => [];
    await late.maintenance.run(MARGIN_MS);

    expect(late.reversed).toEqual([]);
    expect(await statuses()).toEqual({ slow: "granted" });
    const account = await new PgUnitOfWork(database).run(({ accounts }) =>
        accounts.findById(accountId)
    );
    expect(account).toMatchObject({ refundCount: 0 });
});

it("takes nothing back by an old answer when the store reversed the refund since", async () => {
    const server = startServer();
    const { buy, accountId } = await player(server);
    const askedAt = addSeconds(start, 60);
    now = askedAt;
    const { promise, resolve } = Promise.withResolvers<Array<VoidedReceipt>>();
    server.slow.answer = () => promise;
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ failedRefundPolls: ["slow"] });
    resolve(["order", "other"].map((transactionId) => ({ transactionId, voidedAt: askedAt })));

    // The store took one refund back, and the player sent that receipt. No pass came between.
    now = addSeconds(now, 24 * 3600);
    const reversedAt = addSeconds(now, -60);
    expect(await buy("slow", "order", "production")).toMatchObject({ status: "granted" });
    server.slow.answer = async () => [{ transactionId: "order", reversedAt }];

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 0,
        failedRefundPolls: [],
    });
    expect(server.slow.asked).toEqual([null, askedAt]);
    expect(await cursorOf("slow")).toEqual(now);
    expect(await statuses()).toEqual({ slow: "granted" });
    expect(server.reversed).toEqual([]);
    // The rest of the old answer counts.
    await expect(buy("slow", "other")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });
    const account = await new PgUnitOfWork(database).run(({ accounts }) =>
        accounts.findById(accountId)
    );
    expect(account).toMatchObject({ refundCount: 0 });
});

it("keeps a void when another server has moved the cursor past its reversal", async () => {
    const server = startServer();
    const { buy } = await player(server);
    now = addSeconds(start, 60);
    server.slow.void("order", now);
    await server.maintenance.run(MARGIN_MS);

    // Meanwhile the other server heard that the store refunded it once more.
    now = addSeconds(now, 60);
    server.slow.answer = async () => {
        await moveCursor("slow", now);
        return [{ transactionId: "order", reversedAt: now }];
    };
    await server.maintenance.run(MARGIN_MS);

    await expect(buy("slow", "order")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });
});

it.each([
    ["left it for later", true],
    ["wasn't told of it yet", false],
])(
    "holds a window back for a refund it is told of when another server %s and moved the cursor past it",
    async (_name, waits) => {
        const server = startServer({ refundPolls: { patienceMs: 20_000 } });
        const other = startServer();
        await database.insert(schema.eventWindows).values({
            id: randomUUID(),
            templateId: "spending",
            startsAt: start,
            endsAt: addSeconds(start, 3600),
            createdAt: start,
        });
        const { baseId, buy } = await player(server);
        await buy("slow", "order");
        if (waits) {
            // After the window's end: its own settle doesn't wait for it.
            await hold(baseId, addSeconds(start, 3601));
        }
        const due = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);

        // Refunded long ago, but the store lists it only after the other server asked.
        now = addSeconds(due, -10);
        const refunds = [{ transactionId: "order", voidedAt: addSeconds(start, 60) }];
        const asked = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<Array<VoidedReceipt>>();
        server.slow.answer = () => {
            asked.resolve();
            return answer.promise;
        };
        const pass = server.maintenance.run(MARGIN_MS);
        await asked.promise;
        await other.maintenance.run(MARGIN_MS);
        now = due;
        if (waits) {
            other.slow.answer = async () => refunds;
            expect(await other.maintenance.run(MARGIN_MS)).toMatchObject({ frozenWindows: 0 });
        }
        answer.resolve(refunds);

        expect(await pass).toMatchObject({ frozenWindows: 0, waitingWindows: 1 });
    }
);

it("holds no window back for a test refund that another server left for later", async () => {
    const server = startSandboxServer({ refundPolls: { patienceMs: 20_000 } });
    const { baseId, buy } = await player(server);
    await buy("slow", "order");
    await hold(baseId, addSeconds(start, 3601));
    await database.insert(schema.eventWindows).values({
        id: randomUUID(),
        templateId: "spending",
        startsAt: start,
        endsAt: addSeconds(start, 3600),
        createdAt: start,
    });
    now = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
    server.slow.answer = async () => {
        await moveCursor("slow:sandbox", now);
        return [{ transactionId: "order", voidedAt: addSeconds(start, 60) }];
    };

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        failedRefundPolls: ["slow:sandbox"],
        frozenWindows: 1,
    });
});

it("lets go of a reversed refund only once the whole answer is used", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const server = startServer({ unitOfWork });
    const { buy } = await player(server);
    now = addSeconds(start, 60);
    server.slow.void("order", now);
    await server.maintenance.run(MARGIN_MS);

    now = addSeconds(now, 60);
    server.slow.answer = async () => [
        { transactionId: "order", reversedAt: addSeconds(start, 90) },
        { transactionId: "other", voidedAt: now },
    ];
    const runAlone = unitOfWork.runAlone.bind(unitOfWork);
    vi.spyOn(unitOfWork, "runAlone").mockImplementationOnce(async (work) => {
        // Granted now, an older answer of another server could still take it back.
        await expect(buy("slow", "order")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });
        return runAlone(work);
    });
    await server.maintenance.run(MARGIN_MS);

    expect(await buy("slow", "order")).toMatchObject({ status: "granted" });
    expect.assertions(2);
});

it("lets go of a refund that an older answer brought in while the reversal was used", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const server = startServer({ unitOfWork });
    const { buy } = await player(server);
    now = addSeconds(start, 60);
    server.slow.answer = async () => [
        { transactionId: "order", reversedAt: now },
        { transactionId: "other", voidedAt: now },
    ];
    const runAlone = unitOfWork.runAlone.bind(unitOfWork);
    vi.spyOn(unitOfWork, "runAlone").mockImplementationOnce(async (work) => {
        await new PgUnitOfWork(database).run(({ receipts }) =>
            receipts.recordUnmatchedVoid({ provider: "slow", transactionId: "order" }, start)
        );
        return runAlone(work);
    });

    await server.maintenance.run(MARGIN_MS);

    expect(await buy("slow", "order")).toMatchObject({ status: "granted" });
});

it.each([
    ["no refund waits", false, startServer],
    ["another refund waits for an arrival", true, startServer],
    ["another test refund waits for an arrival", true, startSandboxServer],
])(
    "takes nothing back by an old answer once another server heard that it is paid, while %s",
    async (_name, waits, startOne) => {
        const late = startOne({ refundPolls: { patienceMs: 20_000 } });
        const server = startOne();
        const [{ buy }, held] = [await player(server), await player(server, 2)];
        await held.buy("slow", "held");
        now = addSeconds(start, 60);
        const waiting = waits ? [{ transactionId: "held", voidedAt: now }] : [];
        if (waits) {
            await hold(held.baseId, now);
        }
        server.slow.answer = async () => waiting;
        await server.maintenance.run(MARGIN_MS);

        // The late server is told of a refund, but slowly.
        now = addSeconds(now, 60);
        const refunds = [...waiting, { transactionId: "order", voidedAt: now }];
        const asked = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<Array<VoidedReceipt>>();
        late.slow.answer = () => {
            asked.resolve();
            return answer.promise;
        };
        const pass = late.maintenance.run(MARGIN_MS);
        await asked.promise;
        // The other one hears of it too, then that the store took it back, and grants the purchase.
        server.slow.answer = async () => refunds;
        await server.maintenance.run(MARGIN_MS);
        now = addSeconds(now, 5);
        server.slow.answer = async () => [...waiting, { transactionId: "order", reversedAt: now }];
        await server.maintenance.run(MARGIN_MS);
        expect(await buy("slow", "order")).toMatchObject({ status: "granted" });
        answer.resolve(refunds);
        await pass;

        const bought = await database.select().from(schema.receipts);
        expect(bought.find(({ transactionId }) => transactionId === "order")).toMatchObject({
            status: "granted",
        });
    }
);

/** Leaves the store's answers to the test: one for each question, in order. */
function answerByHand(store: TestStore) {
    const answers: Array<PromiseWithResolvers<Array<VoidedReceipt>>> = [];
    store.answer = () => {
        const answer = Promise.withResolvers<Array<VoidedReceipt>>();
        answers.push(answer);
        return answer.promise;
    };

    return answers;
}

/** Adds a window that scores purchases for an hour from the start. Returns when it is due. */
async function spendingWindow(): Promise<Date> {
    const endsAt = addSeconds(start, 3600);
    await database.insert(schema.eventWindows).values({
        id: randomUUID(),
        templateId: "spending",
        startsAt: start,
        endsAt,
        createdAt: start,
    });

    return new Date(endsAt.getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
}

/** Lets promises that have settled be handled. */
const handled = () => new Promise((resolve) => setImmediate(resolve));

it.each([1, 2])(
    "reads a store that is always slower than a pass, with %i servers and a pass an hour",
    async (count) => {
        const servers = Array.from({ length: count }, () => startServer());
        const answers = servers.map(({ slow }) => answerByHand(slow));
        const { buy } = await player(servers[0]);

        for (const hour of [1, 2, 3]) {
            now = addSeconds(start, hour * 3600);
            const askedAt = now;
            await buy("slow", `order ${hour}`);
            const passes = await Promise.all(
                servers.map(({ maintenance }) => maintenance.run(MARGIN_MS))
            );
            for (const pass of passes) {
                expect(pass).toMatchObject({ refundedReceipts: 0, failedRefundPolls: ["slow"] });
            }

            now = addSeconds(now, 60);
            for (const asked of answers) {
                expect(asked).toHaveLength(hour);
                asked[hour - 1].resolve([{ transactionId: `order ${hour}`, voidedAt: askedAt }]);
            }
            await handled();
            const used = await Promise.all(servers.map(({ refunds }) => refunds.useLateAnswers()));

            // Every server used its own, and the refund counted once.
            expect(used.flat().reduce((sum, { refunded }) => sum + refunded, 0)).toBe(1);
            expect(await cursorOf("slow")).toEqual(askedAt);
            // Once only, and it asks no store.
            expect(await servers[0].refunds.useLateAnswers()).toEqual([]);
            expect(servers[0].slow.asked).toHaveLength(hour);
        }
        const bought = await database.select().from(schema.receipts);
        expect(bought.map(({ status }) => status)).toEqual(["voided", "voided", "voided"]);
    }
);

it("freezes a window once a store that is always slow was read after it was due", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = addSeconds(start, 60);
    await server.maintenance.run(MARGIN_MS);
    answers[0].resolve([]);
    await handled();
    expect(await server.refunds.useLateAnswers()).toMatchObject([{ name: "slow" }]);

    // It was read, but before the window was due.
    now = dueAt;
    const waiting = { frozenWindows: 0, waitingWindows: 1, failedRefundPolls: ["slow"] };
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject(waiting);
    answers[1].resolve([{ transactionId: "order", voidedAt: now }]);
    await handled();
    expect(await server.refunds.useLateAnswers()).toMatchObject([{ refunded: 1 }]);

    now = addSeconds(now, 3600);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 1,
        waitingWindows: 0,
        failedRefundPolls: ["slow"],
    });
});

it("keeps a window waiting for a refund left for later while the store is slow", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    const { baseId, buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    // After the window was due, so the cursor stops after that too.
    now = addSeconds(dueAt, 60);
    await hold(baseId, now);
    await server.maintenance.run(MARGIN_MS);
    answers[0].resolve([{ transactionId: "order", voidedAt: now }]);
    await handled();
    expect(await server.refunds.useLateAnswers()).toMatchObject([
        { refunded: 0, pending: [{ baseId }] },
    ]);

    now = addSeconds(now, 60);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 0,
        waitingWindows: 1,
        pendingBases: [baseId],
    });
});

it.each([
    ["another server", "is slow", () => new Promise<never>(() => {})],
    ["a restarted server", "fails", () => Promise.reject(new Error("HTTP 500"))],
])(
    "keeps a window waiting for a refund left for later on %s whose store %s",
    async (_server, _store, answer) => {
        const server = startServer();
        const { baseId, buy } = await player(server);
        const dueAt = await spendingWindow();
        await buy("slow", "order");
        // After the window was due, so the cursor stops after that too.
        now = addSeconds(dueAt, 60);
        await hold(baseId, now);
        server.slow.void("order", now);
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 0,
            waitingWindows: 1,
            pendingBases: [baseId],
        });

        now = addSeconds(now, 60);
        const other = startServer();
        other.slow.answer = answer;
        expect(await other.maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 0,
            waitingWindows: 1,
        });
    }
);

it("keeps no other window waiting for a refund that another server left for later", async () => {
    const server = startServer();
    const [held, { buy }] = [await player(server), await player(server, 2)];
    // Granted before the window, so it has no points in it.
    await held.buy("slow", "held");
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    // After the window's end: its own settle doesn't wait for it.
    await hold(held.baseId, addSeconds(start, 3601));
    server.slow.void("held", addSeconds(start, 60));
    now = dueAt;
    expect(await server.refunds.reconcile()).toMatchObject({
        refundedReceipts: 0,
        pending: [{ baseId: held.baseId }],
    });

    // The question starts before the refund, but the store was read through the due time.
    expect(await cursorOf("slow")).toEqual(addMilliseconds(start, 60_000 - 1));
    const other = startServer();
    other.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    expect(await other.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 1,
        waitingWindows: 0,
        failedRefundPolls: ["slow"],
        pendingBases: [held.baseId],
    });
});

it("waits no longer for a refund left for later once it is applied", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const server = startServer({ unitOfWork });
    const { baseId, buy } = await player(server);
    now = await spendingWindow();
    await buy("slow", "order");
    // After the window's end: its own settle doesn't wait for it.
    await hold(baseId, addSeconds(start, 3601));
    server.slow.void("order", addSeconds(start, 60));
    server.slow.void("other", addSeconds(start, 61));
    expect(await server.refunds.reconcile()).toMatchObject({ pending: [{ baseId }] });

    // Applied at last, but the pass stops before it can say so beside the cursor.
    await database.delete(schema.arrivals);
    await database.delete(schema.unmatchedReceiptVoids);
    const runAlone = unitOfWork.runAlone.bind(unitOfWork);
    vi.spyOn(unitOfWork, "runAlone")
        .mockImplementationOnce((work) => runAlone(work))
        .mockRejectedValueOnce(new Error("busy"));
    await expect(server.refunds.reconcile()).rejects.toThrow("busy");
    expect(await statuses()).toEqual({ slow: "voided" });

    const other = startServer();
    other.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    expect(await other.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 1,
        waitingWindows: 0,
        pendingBases: [],
    });
});

it("freezes a window while the store fails, once an answer left nothing", async () => {
    const server = startServer();
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = dueAt;
    server.slow.void("order", addSeconds(dueAt, -5));
    expect(await server.refunds.reconcile()).toMatchObject({ refundedReceipts: 1, pending: [] });

    now = addSeconds(now, 3600);
    const other = startServer();
    other.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    expect(await other.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 1,
        waitingWindows: 0,
        failedRefundPolls: ["slow"],
    });
});

it("keeps a window waiting when a server of the version before read a store that fails", async () => {
    const server = startServer();
    const { buy } = await player(server);
    now = await spendingWindow();
    await buy("slow", "order");
    await server.refunds.reconcile();
    now = addSeconds(now, 60);
    // It moves only this, and doesn't say whether it left a refund for later.
    await database.update(schema.receiptVoidCursors).set({ through: now });
    server.slow.answer = () => Promise.reject(new Error("HTTP 500"));

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 0,
        waitingWindows: 1,
    });
    server.slow.answer = undefined;
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ frozenWindows: 1 });
});

it("keeps a window waiting while an answer that wasn't used is here", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    const { buy } = await player(server);
    const askedAt = await spendingWindow();
    await buy("slow", "order");
    now = askedAt;
    // Read through the due time already, by another server.
    await moveCursor("slow", now);
    await server.refunds.reconcile();
    // Too old to be used alone, but it tells of a refund that no other server knows.
    now = addSeconds(now, 601);
    answers[0].resolve([{ transactionId: "order", voidedAt: askedAt }]);
    await handled();

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 0,
        waitingWindows: 1,
        failedRefundPolls: ["slow"],
    });
});

/**
 * A server with an answer that tells of a refund and wasn't used, for `reason`, before another
 * server used an earlier one. The store fails since, and a window with its points is due.
 */
async function overtakenAnswer(reason: string) {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const readings = new RefundReadings();
    const server = startServer({ unitOfWork, refundPolls: { patienceMs: PATIENCE_MS, readings } });
    const answers = answerByHand(server.slow);
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = addSeconds(dueAt, 2);
    await server.refunds.reconcile();
    if (reason === "was dated by a wrong clock") {
        readings.distrustDates();
    } else if (reason === "failed to be applied") {
        vi.spyOn(unitOfWork, "runAlone").mockRejectedValueOnce(new Error("busy"));
    } else {
        now = addSeconds(now, 601);
    }
    const refund = { transactionId: "order", voidedAt: addSeconds(dueAt, 1) };
    answers[0].resolve([refund]);
    await handled();
    await server.refunds.useLateAnswers().catch(() => {});
    // Another server had asked just before the refund, and uses that answer only now.
    await moveCursor("slow", dueAt);
    server.slow.answer = () => Promise.reject(new Error("HTTP 500"));

    return { server, refund };
}

it.each(["took over ten minutes", "failed to be applied", "was dated by a wrong clock"])(
    "keeps a window waiting for a refund in an overtaken answer that %s",
    async (reason) => {
        const { server } = await overtakenAnswer(reason);
        const other = startServer();
        other.slow.answer = server.slow.answer;

        for (const { maintenance } of [server, other]) {
            expect(await maintenance.run(MARGIN_MS)).toMatchObject({
                frozenWindows: 0,
                waitingWindows: 1,
            });
        }
    }
);

it.each(["applied", "reversed", "no longer listed"])(
    "waits no longer for a refund in an overtaken answer once it is %s",
    async (end) => {
        const { server, refund } = await overtakenAnswer("took over ten minutes");
        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ waitingWindows: 1 });

        const listed = {
            applied: [refund],
            reversed: [{ transactionId: "order", reversedAt: now }],
            "no longer listed": [],
        }[end]!;
        server.slow.answer = async () => listed;

        expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
            refundedReceipts: end === "applied" ? 1 : 0,
            frozenWindows: 1,
            waitingWindows: 0,
        });
        const cursor = await new PgUnitOfWork(database).run(({ receipts }) =>
            receipts.voidCursor("slow")
        );
        expect(cursor?.leftTransactionIds).toEqual([]);
    }
);

it("keeps a window waiting for a refund that is told while an overtaken answer is noted", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const server = startServer({ unitOfWork });
    const answers = answerByHand(server.slow);
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = addSeconds(dueAt, 2);
    await server.refunds.reconcile();
    now = addSeconds(now, 601);
    answers[0].resolve([{ transactionId: "unknown", voidedAt: dueAt }]);
    await handled();
    // Too old to count alone, so the store is asked what it told since, and is slow again.
    await server.refunds.reconcile();
    await moveCursor("slow", dueAt);
    const refund = { transactionId: "order", voidedAt: now };

    // The second answer comes while the pass looks which refunds of the first are missing.
    const run = unitOfWork.run.bind(unitOfWork);
    vi.spyOn(unitOfWork, "run")
        .mockImplementationOnce((work) => run(work))
        .mockImplementationOnce(async (work) => {
            answers[1].resolve([refund]);
            await handled();
            return run(work);
        });
    server.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    await server.refunds.reconcile();

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 0,
        waitingWindows: 1,
    });
});

it("freezes no window by an answer to a question from before it was due", async () => {
    const server = startServer();
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = addSeconds(dueAt, -10);
    server.slow.answer = async () => {
        now = dueAt;
        return [];
    };
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 0,
        waitingWindows: 1,
    });

    // Refunded while the store answered, before the window was due.
    server.slow.answer = undefined;
    server.slow.void("order", addSeconds(dueAt, -5));
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        refundedReceipts: 1,
        frozenWindows: 1,
    });
});

it("keeps a window waiting when a late answer told of a refund the engine doesn't have", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    const { buy } = await player(server);
    const dueAt = await spendingWindow();
    await buy("slow", "order");
    now = dueAt;
    await server.maintenance.run(MARGIN_MS);
    // Another server, which wasn't told of the refund yet, is faster.
    await moveCursor("slow", now);
    answers[0].resolve([{ transactionId: "order", voidedAt: addSeconds(start, 60) }]);
    await handled();
    server.polled.length = 0;
    expect(await server.refunds.useLateAnswers()).toEqual([]);
    expect(server.polled).toMatchObject([["slow", { message: /another pass read/ }]]);

    // Also on a server that was told nothing, whose store fails.
    const other = startServer();
    other.slow.answer = () => Promise.reject(new Error("HTTP 500"));
    for (const { maintenance } of [server, other]) {
        expect(await maintenance.run(MARGIN_MS)).toMatchObject({
            frozenWindows: 0,
            waitingWindows: 1,
        });
    }
});

it("tells of a store that fails late, and leaves a very late answer to the next pass", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    await buyAtBoth(server);
    now = addSeconds(start, 60);
    const askedAt = now;
    await server.maintenance.run(MARGIN_MS);
    const outage = new Error("HTTP 500");
    answers[0].reject(outage);
    await handled();
    server.polled.length = 0;
    expect(await server.refunds.useLateAnswers()).toEqual([]);
    expect(server.polled).toEqual([["slow", outage]]);

    await server.maintenance.run(MARGIN_MS);
    now = addSeconds(now, 601);
    answers[1].resolve([{ transactionId: "order", voidedAt: askedAt }]);
    await handled();
    expect(await server.refunds.useLateAnswers()).toEqual([]);
    expect(await cursorOf("slow")).toBeNull();

    // The next pass asks what came since, and that is late as well, but not old.
    now = addSeconds(now, 3600);
    await server.maintenance.run(MARGIN_MS);
    expect(server.slow.asked).toEqual([null, null, askedAt]);
    answers[2].resolve([]);
    await handled();
    expect(await server.refunds.useLateAnswers()).toMatchObject([{ refunded: 1 }]);
    expect(await cursorOf("slow")).toEqual(now);
});

it("applies an answer once for passes of one server at the same time", async () => {
    const readings = new RefundReadings();
    const slow = new TestStore();
    const answers = answerByHand(slow);
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const startOne = (patienceMs: number) =>
        startServer({
            unitOfWork,
            receiptProviders: new Map([["slow", slow]]),
            refundPolls: { patienceMs, readings },
        });
    const [hasty, loop, route] = [startOne(50), startOne(20_000), startOne(20_000)];
    const [{ buy }, held] = [await player(hasty), await player(hasty, 2)];
    await buy("slow", "order");
    await held.buy("slow", "held");
    now = addSeconds(start, 60);
    await hold(held.baseId, now);
    await hasty.maintenance.run(MARGIN_MS);
    const passes = [loop, route].map(({ maintenance }) => maintenance.run(MARGIN_MS));
    await handled();
    // The first refund takes long enough for another pass to overtake it, if one may.
    const runAlone = unitOfWork.runAlone.bind(unitOfWork);
    vi.spyOn(unitOfWork, "runAlone").mockImplementationOnce(async (work) => {
        await Promise.race([...passes, setTimeout(1000)]);
        return runAlone(work);
    });

    answers[0].resolve([
        { transactionId: "held", voidedAt: now },
        { transactionId: "order", voidedAt: now },
    ]);
    await handled();
    const used = await hasty.refunds.useLateAnswers();

    const results = await Promise.all(passes);
    for (const result of results) {
        expect(result).toMatchObject({ failedRefundPolls: [], pendingBases: [held.baseId] });
    }
    const refunded = [
        ...used.map((late) => late.refunded),
        ...results.map(({ refundedReceipts }) => refundedReceipts),
    ];
    expect(refunded.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(answers).toHaveLength(1);
});

it("uses no late answer once the server stops", async () => {
    const server = startServer();
    const answers = answerByHand(server.slow);
    await buyAtBoth(server);
    now = addSeconds(start, 60);
    await server.maintenance.run(MARGIN_MS);
    answers[0].resolve([{ transactionId: "order", voidedAt: now }]);
    await handled();
    const reason = new Error("stopping");

    await expect(server.refunds.useLateAnswers(AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(await cursorOf("slow")).toBeNull();
    expect(await statuses()).toMatchObject({ slow: "granted" });
});

/** A running server whose only store is `store`, with its log lines; only an operator maintains it. */
async function startApp(store: TestStore) {
    const lines: Array<string> = [];
    const app = await createApp(
        {
            databaseUrl,
            authSecret: "test",
            contentPackDir: packDir,
            receiptsFake: true,
            maintenanceToken: "maintenance",
            logger: serverLogger({ write: (line: string) => void lines.push(line) }),
        },
        store
    );
    const maintain = async () => {
        const pass = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        return pass.json<{ failedRefundPolls: Array<string> }>();
    };

    return { app, maintain, log: () => lines.join("") };
}

it("uses a late answer to an operator's pass by itself, and stops while a store answers", async () => {
    const store = new TestStore();
    const answers = answerByHand(store);
    const server = await startApp(store);
    let isOpen = true;
    onTestFinished(async () => {
        if (isOpen) {
            await server.app.close();
        }
    });
    expect(await server.maintain()).toMatchObject({ failedRefundPolls: ["fake"] });

    answers[0].resolve([{ transactionId: "order", voidedAt: start }]);
    await expect.poll(() => database.$count(schema.unmatchedReceiptVoids), WAIT).toBe(1);
    await vi.waitUntil(() => server.log().includes("used the late answer"), WAIT);

    // Another question, still open when the server stops.
    const pass = server.maintain();
    await vi.waitUntil(() => answers.length === 2, WAIT);
    const stoppedAt = performance.now();
    isOpen = false;
    await server.app.close();
    expect(performance.now() - stoppedAt).toBeLessThan(5000);
    await pass;
    answers[1].resolve([{ transactionId: "too late", voidedAt: start }]);
    await handled();
    expect(await database.$count(schema.unmatchedReceiptVoids)).toBe(1);
}, 120_000);

it("takes back a purchase that Play saw refunded while the server's clock was ahead", async () => {
    /** How far Play's clock is behind the server's. */
    const behindSeconds = 5;
    let buyer: string | undefined;
    const seenAt = new Map<string, Date>();
    const play = await startGooglePlayStub(({ url }) => {
        if (url.pathname === "/token") {
            return { body: { access_token: "token", expires_in: 3600 } };
        }
        if (url.pathname.endsWith("/voidedpurchases")) {
            const from = Number(url.searchParams.get("startTime") ?? 0);
            const voidedPurchases = [...seenAt]
                .filter(([, at]) => at.getTime() >= from)
                .map(([orderId, at]) => ({ orderId, voidedTimeMillis: String(at.getTime()) }));
            return { body: { voidedPurchases } };
        }
        return {
            body: {
                orderId: url.pathname.split("/").at(-1),
                purchaseState: 0,
                obfuscatedExternalAccountId: buyer,
            },
        };
    });
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, { now: () => now });
    const server = startServer({ receiptProviders: new Map([["google-play", provider]]) });
    const { accountId, baseId } = await player(server);
    buyer = accountId;
    await server.receipts.grant(accountId, baseId, {
        provider: "google-play",
        receipt: { productId: "pack", purchaseToken: "order" },
    });
    now = addSeconds(start, 60);
    const askedAt = now;
    expect(await server.refunds.reconcile()).toMatchObject({ refundedReceipts: 0 });
    expect(await cursorOf("google-play")).toEqual(askedAt);

    now = addSeconds(now, 1);
    seenAt.set("order", addSeconds(now, -behindSeconds));
    now = addSeconds(now, 60);

    expect(await server.refunds.reconcile()).toMatchObject({ refundedReceipts: 1, pending: [] });
    expect(await statuses()).toEqual({ "google-play": "voided" });
    expect(await cursorOf("google-play")).toEqual(now);

    // It is listed again, and changes nothing.
    now = addSeconds(now, 60);
    expect(await server.refunds.reconcile()).toMatchObject({ refundedReceipts: 0, pending: [] });
    expect(await database.select().from(schema.accounts)).toMatchObject([{ refundCount: 1 }]);
});
