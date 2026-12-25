import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    createServices,
    DEFAULT_FREEZE_DELAY_MS,
    DomainEventBus,
    type ReversedPurchase,
} from "@4x-engine/application";
import {
    addAmounts,
    addSeconds,
    clawBackReceipt,
    foundBase,
    MS_PER_HOUR,
    type ContentPack,
    type ReceiptProvider,
    type StoreNotice,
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
import { addArrival, testArrival } from "./arrival-kinds.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const MARGIN_MS = 24 * MS_PER_HOUR;
const STORE = "store";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let pack: ContentPack;
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const resources = JSON.parse(await readFile(join(packDir, "resources.json"), "utf8"));
    const reward = { resources: { gems: 100 }, items: { "crate-alpha": 3 } };
    const files = {
        resources: [...resources, { id: "gems", premium: true }],
        products: [
            { id: "pack", reward },
            { id: "once", reward, limit: 1 },
            { id: "daily", reward, limit: 1, limitResets: "daily" },
        ],
        events: [
            {
                id: "spending",
                durationSeconds: 3600,
                rules: [{ on: "receipt.granted", points: 20 }],
                tiers: [{ points: 20, reward: { items: { "crate-alpha": 5 } } }],
            },
        ],
        quests: {
            quests: [
                {
                    id: "buyer",
                    reset: "none",
                    steps: [
                        {
                            count: { on: "receipt.granted", points: 1 },
                            target: 9,
                            reward: { resources: { gems: 1 } },
                        },
                    ],
                },
            ],
        },
    };
    for (const [name, content] of Object.entries(files)) {
        await writeFile(join(packDir, `${name}.json`), JSON.stringify(content));
    }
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

/** A server whose store lists `notices`, whatever it is asked. */
function startServer(notices: Array<StoreNotice> = []) {
    const store = { notices };
    const reversed: Array<ReversedPurchase> = [];
    const fake = new FakeReceiptProvider();
    const provider: ReceiptProvider = {
        verify: (receipt, accountId) => fake.verify(receipt, accountId),
        listVoided: async () => [...store.notices],
    };
    const services = createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connectForTest(databaseUrl)),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        receiptProviders: new Map([[STORE, provider]]),
        refundPolls: { onReversed: (purchase) => reversed.push(purchase) },
    });

    return { ...services, store, reversed };
}

type Server = ReturnType<typeof startServer>;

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
    const buy = (transactionId: string, productId = "pack", environment = "production") =>
        server.receipts.grant(accountId, base.id, {
            provider: STORE,
            receipt: { transactionId, productId, environment },
        });

    return { accountId, baseId: base.id, homeWorldId, buy };
}

type Player = Awaited<ReturnType<typeof player>>;

/** Runs a player's action as its route does, with a key of its own. */
const act = <T>(server: Server, { accountId }: Player, action: () => Promise<T>) =>
    server.actions.within({ accountId, key: randomUUID(), requestHash: "test" }, () => {}, action);

/** What the player has of what the products give, with what they owe taken off. */
async function goodsOf({ accountId, baseId }: Player) {
    return new PgUnitOfWork(database).run(async ({ bases, accounts, reports }) => {
        const base = (await bases.findById(baseId))!;
        const account = await accounts.findById(accountId);

        return {
            gems: (base.resources.gems ?? 0) - (base.debt.gems ?? 0),
            crates: base.items["crate-alpha"] ?? 0,
            refunds: account?.refundCount,
            restored: (await reports.inbox(baseId)).filter(
                ({ type }) => type === "receipt.restored"
            ).length,
        };
    });
}

/** Takes these from the base, as if the player had used them, or all it has. Returns how many. */
const use = ({ baseId }: Player, wanted: { gems?: number; crates?: number }) =>
    new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(baseId))!;
        const gems = Math.min(wanted.gems ?? 0, base.resources.gems ?? 0);
        const crates = Math.min(wanted.crates ?? 0, base.items["crate-alpha"] ?? 0);
        await bases.update({
            ...base,
            resources: addAmounts(base.resources, { gems: -gems }),
            items: addAmounts(base.items, { "crate-alpha": -crates }),
        });

        return { gems, crates };
    });

const receiptOf = async (transactionId: string) =>
    new PgUnitOfWork(database).run(({ receipts }) =>
        receipts.find({ provider: STORE, transactionId })
    );

/** Adds an arrival of the base that no server knows the kind of. Returns how to end it. */
async function hold({ baseId }: Player) {
    const arrival = testArrival({ kind: "newer", dueAt: now, baseIds: [baseId] });
    await new PgUnitOfWork(database).run((repositories) => addArrival(repositories, arrival));

    return () => database.delete(schema.arrivals);
}

const refundOf = (transactionId: string): StoreNotice => ({
    transactionId,
    voidedAt: addSeconds(now, -60),
    signedAt: now,
});
const reversalOf = (transactionId: string): StoreNotice => ({ transactionId, reversedAt: now });

/** The first points in a leaderboard or a list of quests. */
const pointsIn = (view: unknown) => JSON.stringify(view).match(/"points":(\d+)/)?.[1];

/** A pass a minute later, once the store lists these. */
async function poll(server: Server, ...notices: Array<StoreNotice>) {
    server.store.notices = notices;
    now = addSeconds(now, 60);

    return server.refunds.reconcile();
}

it("gives back what the void took, once, however often the store lists the reversal", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("order");
    await use(buyer, { gems: 70, crates: 2 });
    expect(await poll(server, refundOf("order"))).toMatchObject({ refundedReceipts: 1 });
    expect(await goodsOf(buyer)).toEqual({ gems: -70, crates: 0, refunds: 1, restored: 0 });

    const reversal = reversalOf("order");
    for (let pass = 0; pass < 3; pass++) {
        expect(await poll(server, reversal)).toMatchObject({ refundedReceipts: 0, pending: [] });
        expect(await goodsOf(buyer)).toEqual({ gems: 30, crates: 1, refunds: 0, restored: 1 });
    }
    expect(await receiptOf("order")).toMatchObject({
        status: "granted",
        voidedAt: null,
        reversedAt: "reversedAt" in reversal && reversal.reversedAt,
        amounts: { gems: 30 },
        debtPaid: { gems: 70 },
        items: { "crate-alpha": 3 },
        unrecoveredItems: {},
    });
    expect(server.reversed).toEqual([]);
    expect(await buyer.buy("order")).toMatchObject({ status: "granted" });

    // The report is dated when the goods came, not when the store told of it.
    const { reports } = await server.reports.getReports(buyer.accountId, buyer.baseId);
    expect(reports.find(({ type }) => type === "receipt.restored")).toMatchObject({
        at: addSeconds(now, -120).toISOString(),
        payload: { productId: "pack", reward: { items: { "crate-alpha": 1 } } },
    });
});

it("counts the missing items of the purchase alone, not those of a tier it reached", async () => {
    const server = startServer();
    const buyer = await player(server);
    const { id } = await server.events.createWindow("operator", {
        templateId: "spending",
        startsAt: start,
    });
    await buyer.buy("order");
    await act(server, buyer, () => server.events.claimTier(buyer.accountId, buyer.baseId, id, 0));
    await use(buyer, { crates: 5 });
    await poll(server, refundOf("order"));
    expect(await goodsOf(buyer)).toMatchObject({ crates: 0 });

    await poll(server, reversalOf("order"));

    // The void had taken all 3 of the purchase, and none was left for the tier's 5.
    expect(await goodsOf(buyer)).toMatchObject({ gems: 100, crates: 3 });
});

it("takes the goods again for a refund after the reversal, and gives them back once more", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("order");
    const told: Array<StoreNotice> = [];
    for (let round = 0; round < 3; round++) {
        told.push(refundOf("order"));
        await poll(server, ...told);
        expect(await goodsOf(buyer)).toMatchObject({ gems: 0, crates: 0, refunds: 1 });
        told.unshift(reversalOf("order"));
        await poll(server, ...told);
        expect(await goodsOf(buyer)).toMatchObject({ gems: 100, crates: 3, refunds: 0 });
    }
    expect(await goodsOf(buyer)).toMatchObject({ restored: 3 });

    // Listed late and alone, an earlier notice changes nothing.
    for (const notice of told) {
        await poll(server, notice);
        expect(await goodsOf(buyer)).toMatchObject({ gems: 100, crates: 3, refunds: 0 });
    }
});

it("goes by what was told last when a second refund comes before the reversal", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("order");
    const [first, reversal, second] = [0, 60, 120].map((seconds) => {
        now = addSeconds(start, 600 + seconds);
        return seconds === 60 ? reversalOf("order") : refundOf("order");
    });

    await poll(server, first);
    await poll(server, second);
    await poll(server, reversal);

    expect(await receiptOf("order")).toMatchObject({ status: "voided" });
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, refunds: 1, restored: 0 });
});

it("doesn't take goods back by a refund that is listed only after its reversal", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("order");
    const refund = refundOf("order");
    now = addSeconds(now, 60);

    await poll(server, reversalOf("order"));
    await poll(server, refund);

    expect(await goodsOf(buyer)).toEqual({ gems: 100, crates: 3, refunds: 0, restored: 0 });
});

it("gives back once when two servers use the reversal at the same time", async () => {
    const servers = [startServer(), startServer()];
    const buyer = await player(servers[0]);
    for (const order of ["1", "2", "3"]) {
        await buyer.buy(order);
    }
    await poll(servers[0], refundOf("1"), refundOf("2"), refundOf("3"));
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, refunds: 3 });

    const reversals = [reversalOf("1"), reversalOf("3")];
    await Promise.all(servers.map((server) => poll(server, ...reversals)));

    expect(await goodsOf(buyer)).toEqual({ gems: 200, crates: 6, refunds: 1, restored: 2 });
});

it.each(["once", "daily"])(
    "holds its slot of the limit of %s again, also beside a purchase that took it since",
    async (productId) => {
        const server = startServer();
        const buyer = await player(server);
        const soldOut = async () =>
            (await server.receipts.getProducts(buyer.accountId, buyer.baseId)).products.find(
                ({ id }) => id === productId
            )?.soldOut;
        await buyer.buy("first", productId);
        await poll(server, refundOf("first"));
        expect(await soldOut()).toBe(false);
        await buyer.buy("second", productId);
        const { countedAt } = (await receiptOf("first"))!;

        await poll(server, reversalOf("first"));

        // Both are paid, so both stay: the limit is passed, and nothing is sold until it's free.
        expect(await goodsOf(buyer)).toMatchObject({ gems: 200, crates: 6, refunds: 0 });
        expect(await receiptOf("first")).toMatchObject({ status: "granted", countedAt });
        await poll(server, refundOf("second"));
        expect(await soldOut()).toBe(true);
        await expect(
            act(server, buyer, () =>
                server.receipts.reserve(buyer.accountId, buyer.baseId, productId)
            )
        ).rejects.toMatchObject({ code: "PURCHASE_LIMIT_REACHED" });

        // A day later only a limit for life still counts it.
        now = addSeconds(now, 24 * 3600);
        expect(await soldOut()).toBe(productId === "once");
    }
);

it("never counts a test purchase, but gives its goods back", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("paid");
    await buyer.buy("test", "pack", "sandbox");
    await poll(server, refundOf("paid"), refundOf("test"));
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, refunds: 1 });

    await poll(server, reversalOf("test"));

    expect(await goodsOf(buyer)).toEqual({ gems: 100, crates: 3, refunds: 1, restored: 1 });
});

it("leaves points, progress and rankings as they are, in a frozen window and a running one", async () => {
    const server = startServer();
    const buyer = await player(server);
    const { id: frozenId } = await server.events.createWindow("operator", {
        templateId: "spending",
        startsAt: start,
    });
    now = addSeconds(start, 1800);
    const { id: openId } = await server.events.createWindow("operator", {
        templateId: "spending",
        startsAt: now,
    });
    await buyer.buy("kept");
    await buyer.buy("order");
    now = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({ frozenWindows: 1 });
    const board = (windowId: string) =>
        server.events.leaderboard(buyer.accountId, windowId, {
            scope: "personal",
            worldId: buyer.homeWorldId,
        });
    const scores = async () => ({
        frozen: await board(frozenId),
        open: await board(openId),
        quests: await server.quests.getQuests(buyer.accountId, buyer.baseId),
    });

    await poll(server, refundOf("order"));
    const afterVoid = await scores();
    expect([pointsIn(afterVoid.frozen), pointsIn(afterVoid.open)]).toEqual(["40", "20"]);
    expect(pointsIn(afterVoid.quests)).toBe("1");
    await poll(server, reversalOf("order"));
    expect(await scores()).toEqual(afterVoid);
    // A second refund has no points to take, or the kept purchase would lose its own.
    await poll(server, refundOf("order"));
    expect(await scores()).toEqual(afterVoid);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 100 });
});

it("leaves a reversal whose base waits for a later pass, and lets no ranking wait for it", async () => {
    const server = startServer();
    const [held, other] = [await player(server), await player(server, 2)];
    await server.events.createWindow("operator", { templateId: "spending", startsAt: start });
    await held.buy("held");
    await other.buy("other");
    await poll(server, refundOf("held"), refundOf("other"));
    now = new Date(addSeconds(start, 3600).getTime() + DEFAULT_FREEZE_DELAY_MS + 1000);
    const release = await hold(held);
    const told = now;
    const reversals = [reversalOf("held"), reversalOf("other")];
    server.store.notices = reversals;
    now = addSeconds(now, 60);

    expect(await server.maintenance.run(MARGIN_MS)).toMatchObject({
        frozenWindows: 1,
        waitingWindows: 0,
        pendingBases: [held.baseId],
    });
    expect(await receiptOf("held")).toMatchObject({ status: "voided" });
    expect(await goodsOf(other)).toMatchObject({ gems: 100, restored: 1 });
    // The next question starts before it, on whichever server.
    const cursor = await new PgUnitOfWork(database).run(({ receipts }) =>
        receipts.voidCursor(STORE)
    );
    expect(cursor).toMatchObject({ leftTransactionIds: [], readThrough: now });
    expect(cursor!.through.getTime()).toBe(told.getTime() - 1);

    await release();
    await poll(server, ...reversals);
    expect(await goodsOf(held)).toEqual({ gems: 100, crates: 3, refunds: 0, restored: 1 });
    expect(await goodsOf(other)).toMatchObject({ gems: 100, restored: 1 });
});

it("gives back what an answer from before the first grant took, once the reversal is listed", async () => {
    const server = startServer();
    const buyer = await player(server);
    now = addSeconds(start, 60);
    const refund = refundOf("order");
    // The store reversed it and the player sent the receipt, before the answer is used.
    now = addSeconds(now, 60);
    const reversal = reversalOf("order");
    await buyer.buy("order");
    await poll(server, refund);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, refunds: 1 });

    await poll(server, reversal);

    expect(await goodsOf(buyer)).toEqual({ gems: 100, crates: 3, refunds: 0, restored: 1 });
});

it("gives back what another server takes while the reversal is used", async () => {
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl));
    const server = startServer();
    const buyer = await player(server);
    now = addSeconds(start, 60);
    const refund = refundOf("order");
    now = addSeconds(now, 60);
    const notices = [reversalOf("order"), refundOf("unknown")];
    // Bought once this server has looked at the reversal, and taken back by the older answer that
    // another one still has. That moves no cursor.
    const runAlone = vi.spyOn(PgUnitOfWork.prototype, "runAlone");
    runAlone.mockImplementationOnce(async (work) => {
        await buyer.buy("order");
        const base = await unitOfWork.run(({ bases }) => bases.findById(buyer.baseId));
        expect(base?.items["crate-alpha"]).toBe(3);
        await voidAsBefore("order", refund);
        return unitOfWork.runAlone(work);
    });

    await poll(server, ...notices);
    runAlone.mockRestore();

    expect(await goodsOf(buyer)).toEqual({ gems: 100, crates: 3, refunds: 0, restored: 1 });
});

/** Voids a granted purchase as a server of the version before does: it saves no more than this. */
async function voidAsBefore(transactionId: string, notice: StoreNotice) {
    const voidedAt = "voidedAt" in notice ? notice.voidedAt : null;
    const missing = await new PgUnitOfWork(database).run(async ({ bases, receipts, accounts }) => {
        const receipt = (await receipts.find({ provider: STORE, transactionId }))!;
        expect(receipt.status).toBe("granted");
        const base = (await bases.findByIdForUpdate(receipt.baseId))!;
        const taken = clawBackReceipt(base, receipt);
        await bases.update(taken.base);
        await accounts.recordRefund(receipt.accountId);

        return taken.unrecoveredItems;
    });
    await database.execute(`
        update receipts set status = 'voided', voided_at = '${voidedAt?.toISOString()}',
            unrecovered_items = '${JSON.stringify(missing)}'
        where transaction_id = '${transactionId}'
    `);
}

it("gives back what a server of the version before took, before and after a reversal", async () => {
    const server = startServer();
    const buyer = await player(server);
    await buyer.buy("order");
    now = addSeconds(now, 60);
    const refund = refundOf("order");
    await voidAsBefore("order", refund);
    const reversal = reversalOf("order");
    await poll(server, reversal);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 100, crates: 3, refunds: 0, restored: 1 });

    // It still has the answer from before the reversal.
    await voidAsBefore("order", refund);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, refunds: 1 });
    await poll(server, reversal);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 100, crates: 3, refunds: 0, restored: 2 });

    // It is right about a refund made after the reversal.
    now = addSeconds(now, 600);
    const second = refundOf("order");
    await voidAsBefore("order", second);
    await poll(server, reversal);
    await poll(server, second, reversal);
    expect(await goodsOf(buyer)).toMatchObject({ gems: 0, crates: 0, refunds: 1, restored: 2 });
});

it("tells of a purchase that was never granted, and grants it when it is sent", async () => {
    const server = startServer();
    const buyer = await player(server);
    await poll(server, refundOf("refused"));
    await expect(buyer.buy("refused")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });

    const reversals = [reversalOf("refused"), reversalOf("unseen")];
    await poll(server, ...reversals);
    expect(server.reversed).toEqual(
        ["refused", "unseen"].map((transactionId) => ({
            provider: STORE,
            transactionId,
            environment: "production",
        }))
    );

    expect(await buyer.buy("refused")).toMatchObject({ status: "granted" });
    await poll(server, reversals[0]);
    expect(server.reversed).toHaveLength(2);
    expect(await goodsOf(buyer)).toEqual({ gems: 100, crates: 3, refunds: 0, restored: 0 });
});

it("refuses a purchase that was refunded once more, also when the reversal is listed late", async () => {
    const server = startServer();
    const buyer = await player(server);
    await poll(server, refundOf("order"));
    const reversal = reversalOf("order");
    now = addSeconds(now, 120);
    await poll(server, refundOf("order"));

    await poll(server, reversal);

    await expect(buyer.buy("order")).rejects.toMatchObject({ code: "RECEIPT_VOIDED" });
    expect(server.reversed).toEqual([]);
});

/** Numbers from 0 to 1 that are the same for the same seed (mulberry32). */
function randomOf(seed: number) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
}

const timeOf = (notice: StoreNotice) =>
    "voidedAt" in notice ? notice.voidedAt : notice.reversedAt;

it.each([1, 2, 3, 4, 5, 6])(
    "has what a simple model says after random refunds and reversals (seed %i)",
    async (seed) => {
        const random = randomOf(seed);
        const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(random() * items.length)];
        const servers = [startServer(), startServer()];
        const players = [await player(servers[0]), await player(servers[0], 2)];
        const orders = ["a", "b", "c", "d", "e"].map((id, index) => ({
            id,
            owner: index % players.length,
            told: new Array<StoreNotice>(),
            // The model's ledger: the last notice used, and what a void couldn't take.
            isHeld: true,
            lastToldAt: start,
            missing: 0,
        }));
        const model = players.map(() => ({ gems: 0, crates: 0 }));
        for (const { id, owner } of orders) {
            await players[owner].buy(id);
            model[owner].gems += 100;
            model[owner].crates += 3;
        }

        for (let step = 0; step < 40; step++) {
            now = addSeconds(now, 120);
            const order = pick(orders);
            // The store takes turns: refunded, reversed, refunded.
            order.told.push((order.told.length % 2 ? reversalOf : refundOf)(order.id));
            const owner = pick([0, 1]);
            const spent = await use(players[owner], {
                gems: Math.floor(random() * 30),
                crates: Math.floor(random() * 3),
            });
            model[owner].gems -= spent.gems;
            model[owner].crates -= spent.crates;

            // Any of what was ever told, in any order. At the end, all of it.
            const listed = orders
                .flatMap(({ told }) => told)
                .filter(() => step === 39 || random() < 0.4)
                .map((notice) => ({ notice, place: random() }))
                .toSorted((first, second) => first.place - second.place)
                .map(({ notice }) => notice);
            const latest = orders.flatMap((listedOrder) => {
                const own = listedOrder.told.filter((notice) => listed.includes(notice));
                return own.length > 0 ? [{ order: listedOrder, notice: own.at(-1)! }] : [];
            });
            latest.sort(
                (first, second) =>
                    timeOf(first.notice).getTime() - timeOf(second.notice).getTime() ||
                    first.order.id.localeCompare(second.order.id)
            );
            for (const { order: changed, notice } of latest) {
                const told = "voidedAt" in notice ? notice.signedAt! : notice.reversedAt;
                if (told <= changed.lastToldAt) {
                    continue;
                }
                changed.lastToldAt = told;
                const goods = model[changed.owner];
                if ("voidedAt" in notice && changed.isHeld) {
                    changed.missing = Math.max(0, 3 - goods.crates);
                    goods.gems -= 100;
                    goods.crates -= 3 - changed.missing;
                    changed.isHeld = false;
                } else if ("reversedAt" in notice && !changed.isHeld) {
                    goods.gems += 100;
                    goods.crates += 3 - changed.missing;
                    changed.isHeld = true;
                }
            }
            const asked = random() < 0.3 ? servers : [pick(servers)];
            for (const server of asked) {
                server.store.notices = listed;
            }
            await Promise.all(asked.map(({ refunds }) => refunds.reconcile()));

            for (const [index, goods] of model.entries()) {
                const refunds = orders.filter(
                    ({ owner: ownerOf, isHeld }) => ownerOf === index && !isHeld
                ).length;
                expect(await goodsOf(players[index])).toMatchObject({ ...goods, refunds });
            }
        }
        for (const { id, told } of orders) {
            const last = told.at(-1);
            expect(await receiptOf(id)).toMatchObject({
                status: last && "voidedAt" in last ? "voided" : "granted",
            });
        }
    }
);
