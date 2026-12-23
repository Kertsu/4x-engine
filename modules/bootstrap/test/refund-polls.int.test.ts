import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    createServices,
    DEFAULT_FREEZE_DELAY_MS,
    DomainEventBus,
    RefundReadings,
    type ServiceDependencies,
} from "@4x-engine/application";
import {
    addSeconds,
    foundBase,
    MS_PER_HOUR,
    type ContentPack,
    type VoidedReceipt,
} from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { TEST_AUTH } from "./test-app.js";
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

/** A store whose answers a test gives when it wants to, or as the fake one's by default. */
class TestStore extends FakeReceiptProvider {
    readonly asked: Array<Date | null> = [];
    answer?: () => Promise<Array<VoidedReceipt> | null>;

    override listVoided(since: Date | null): Promise<Array<VoidedReceipt> | null> {
        this.asked.push(since);
        return this.answer ? this.answer() : super.listVoided(since);
    }
}

/** A server with the stores "slow", asked first, and "good". */
function startServer(changes: Partial<ServiceDependencies> = {}) {
    const slow = new TestStore();
    const good = new TestStore();
    const polled: Array<[string, unknown]> = [];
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
            onPolled: (provider, error) => polled.push([provider, error]),
        },
        ...changes,
    });

    return { ...services, slow, good, polled };
}

type Server = ReturnType<typeof startServer>;

/** A purchase of a new player at each of the stores, by store. */
async function buyAtBoth(server: Server) {
    const { accountId } = await server.accounts.createAccount();
    const [{ id: homeWorldId }] = await database.select().from(schema.worlds);
    const base = foundBase(
        pack,
        { id: randomUUID(), accountId, homeWorldId, position: { x: 0, y: 0 } },
        start
    );
    await new PgUnitOfWork(database).run(({ bases }) => bases.insert(base));
    for (const provider of ["slow", "good"]) {
        await server.receipts.grant(accountId, base.id, {
            provider,
            receipt: { transactionId: "order", productId: "pack" },
        });
    }
}

async function statuses() {
    const rows = await database.select().from(schema.receipts);
    return Object.fromEntries(rows.map(({ provider, status }) => [provider, status]));
}

const cursorOf = (provider: string) =>
    new PgUnitOfWork(database).run(({ receipts }) => receipts.voidCursor(provider));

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
    ["just now", 0, []],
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
                await new PgUnitOfWork(database).run(({ receipts }) =>
                    receipts.advanceVoidCursor("slow", movedTo)
                );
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
