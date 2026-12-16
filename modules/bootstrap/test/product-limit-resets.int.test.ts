import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MS_PER_DAY, MS_PER_HOUR } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const LIFETIME_SECONDS = 600;
const MARGIN_MS = MS_PER_HOUR;
const MATCH_MS = 7 * MS_PER_DAY;
/** How far the clock of a server that is behind is off. */
const BEHIND_MS = 100;

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

const product = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    reservationSeconds: LIFETIME_SECONDS,
    reward: { resources: { gems: 10 } },
    ...extra,
});
const files = {
    resources: [{ id: "gems", premium: true }],
    buildings: [],
    // A game day starts at 04:00 UTC, and a week on Sunday.
    time: { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" },
    products: [
        product("daily", { limit: 1, limitResets: "daily" }),
        product("weekly", { limit: 2, limitResets: "weekly" }),
        product("monthly", { limit: 1, limitResets: "monthly" }),
        product("forever", { limit: 1 }),
    ],
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDirectories: Array<string> = [];
let databaseUrl: string;
let database: Connection["db"];
/** The engine's time for every server, give or take a server's own offset. */
let now: Date;
let fakeReceipts: FakeReceiptProvider;

const at = (iso: string) => new Date(iso);
const later = (time: Date, ms: number) => new Date(time.getTime() + ms);

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    await Promise.all(
        packDirectories.map((directory) => rm(directory, { recursive: true, force: true }))
    );
    packDirectories = [];
});

beforeEach(async () => {
    // Before the times each test sets, also for booting, which reads the clock.
    now = at("2026-03-01T00:00:00Z");
    fakeReceipts = new FakeReceiptProvider();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** Boots `packFiles` on the test's database, with a clock `offset` ms off. */
async function startApp(
    {
        packFiles = files,
        offset = 0,
    }: { packFiles?: Record<string, unknown>; offset?: number } = {},
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const contentPackDir = await createPack(packFiles);
    packDirectories.push(contentPackDir);
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            maintenanceToken: "maintenance",
            receiptsFake: true,
            clock: { now: () => later(now, offset) },
            databaseLimits: PATIENT,
            pruneMarginMs: MARGIN_MS,
            ...config,
        },
        fakeReceipts
    );
    onTestFinished(() => app.close());

    return app;
}

type Player = Awaited<ReturnType<typeof player>>;

async function player(app: FastifyInstance) {
    const account = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "buyer" },
    });
    expect(account.statusCode).toBe(201);
    const headers = { authorization: `Bearer ${account.json().token}` };
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { id: String(founded.json().id), headers };
}

function reserve(
    app: FastifyInstance,
    { id, headers }: Player,
    productId: string,
    key = crypto.randomUUID()
) {
    return app.inject({
        method: "POST",
        url: `/bases/${id}/products/${productId}/reserve`,
        headers: { ...headers, "idempotency-key": key },
    });
}

async function reserveOk(app: FastifyInstance, buyer: Player, productId: string) {
    const reserved = await reserve(app, buyer, productId);
    expect(reserved.statusCode).toBe(200);

    return reserved.json<{ reservedUntil: string }>().reservedUntil;
}

async function expectRefused(app: FastifyInstance, buyer: Player, productId: string) {
    const refused = await reserve(app, buyer, productId);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "PURCHASE_LIMIT_REACHED" });
}

async function pay(
    app: FastifyInstance,
    { id, headers }: Player,
    productId: string,
    transactionId = crypto.randomUUID()
) {
    const granted = await app.inject({
        method: "POST",
        url: `/bases/${id}/receipts`,
        headers,
        payload: { provider: "fake", receipt: { transactionId, productId } },
    });
    expect(granted.statusCode).toBe(200);

    return transactionId;
}

async function productOf(app: FastifyInstance, { id, headers }: Player, productId: string) {
    const listed = await app.inject({ url: `/bases/${id}/products`, headers });
    expect(listed.statusCode).toBe(200);

    return listed
        .json<{ products: Array<{ id: string }> }>()
        .products.find((candidate) => candidate.id === productId);
}

async function refund(app: FastifyInstance, transactionId: string) {
    fakeReceipts.void(transactionId, now);
    const pass = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pass.statusCode).toBe(200);

    return pass.json<{ refundedReceipts: number; productReservations: number }>();
}

const reservationsOf = ({ id }: Player) =>
    new PgUnitOfWork(database).run(({ receipts }) => receipts.reservationsOf(id));

const receiptOf = async (transactionId: string) =>
    (await new PgUnitOfWork(database).run(({ receipts }) =>
        receipts.find({ provider: "fake", transactionId })
    ))!;

describe("a limit that resets", () => {
    it("is reached, refuses a reservation, and is free again at the exact reset, for each period", async () => {
        const app = await startApp();
        const periods = [
            { productId: "daily", limit: 1, resetsAt: "2026-03-19T04:00:00.000Z" },
            { productId: "weekly", limit: 2, resetsAt: "2026-03-22T04:00:00.000Z" },
            { productId: "monthly", limit: 1, resetsAt: "2026-04-01T04:00:00.000Z" },
        ];

        for (const { productId, limit, resetsAt } of periods) {
            now = at("2026-03-18T12:00:00Z");
            const buyer = await player(app);
            expect(await productOf(app, buyer, productId)).toMatchObject({
                limit,
                limitResets: productId,
                limitResetsAt: resetsAt,
                soldOut: false,
                reservedUntil: null,
            });
            for (let bought = 0; bought < limit; bought += 1) {
                await reserveOk(app, buyer, productId);
                await pay(app, buyer, productId);
            }
            await expectRefused(app, buyer, productId);
            expect(await productOf(app, buyer, productId)).toMatchObject({ soldOut: true });

            now = later(at(resetsAt), -1);
            await expectRefused(app, buyer, productId);
            expect(await productOf(app, buyer, productId)).toMatchObject({
                soldOut: true,
                limitResetsAt: resetsAt,
            });

            now = at(resetsAt);
            expect(await productOf(app, buyer, productId)).toMatchObject({ soldOut: false });
            await reserveOk(app, buyer, productId);
        }
    });

    it("counts a purchase reserved at 03:59 and paid at 04:01 for the first day, and sells the next day's", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-19T03:59:00Z");
        const firstDay = await reserveOk(app, buyer, "daily");

        // The old day's reservation still holds a slot of the old day only.
        now = at("2026-03-19T04:01:00Z");
        expect(await productOf(app, buyer, "daily")).toMatchObject({
            soldOut: false,
            reservedUntil: firstDay,
            limitResetsAt: "2026-03-20T04:00:00.000Z",
        });
        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({
            unreserved: false,
            grantedAt: now,
            countedAt: at("2026-03-19T03:59:00Z"),
        });
        expect(await productOf(app, buyer, "daily")).toMatchObject({
            soldOut: false,
            reservedUntil: null,
        });

        await reserveOk(app, buyer, "daily");
        const nextDay = await pay(app, buyer, "daily");
        expect(await receiptOf(nextDay)).toMatchObject({ unreserved: false, countedAt: now });
        await expectRefused(app, buyer, "daily");
    });

    it("counts a payment that finishes 3 days later for the day it was reserved", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-19T03:59:00Z");
        await reserveOk(app, buyer, "daily");

        now = at("2026-03-22T04:01:00Z");
        expect(await productOf(app, buyer, "daily")).toMatchObject({ soldOut: false });
        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({
            unreserved: false,
            countedAt: at("2026-03-19T03:59:00Z"),
        });

        expect(await productOf(app, buyer, "daily")).toMatchObject({ soldOut: false });
        await reserveOk(app, buyer, "daily");
    });

    it("keeps one reservation per period: the same one before the reset, a new one after it", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        const key = crypto.randomUUID();
        const first = await reserve(app, buyer, "daily", key);
        expect(first.statusCode).toBe(200);

        // Expired, and reserved again in the same day: the same one, first made at 12:00.
        now = at("2026-03-18T13:00:00Z");
        await reserveOk(app, buyer, "daily");
        expect(await reservationsOf(buyer)).toEqual([
            {
                baseId: buyer.id,
                productId: "daily",
                firstReservedAt: at("2026-03-18T12:00:00Z"),
                reservedAt: now,
                expiresAt: later(now, LIFETIME_SECONDS * 1000),
            },
        ]);

        now = at("2026-03-19T04:00:00Z");
        await reserveOk(app, buyer, "daily");
        expect((await reservationsOf(buyer)).map(({ firstReservedAt }) => firstReservedAt)).toEqual(
            [at("2026-03-18T12:00:00Z"), at("2026-03-19T04:00:00Z")]
        );

        // A repeat of the first action gets its answer and changes nothing.
        const repeat = await reserve(app, buyer, "daily", key);
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        expect(await reservationsOf(buyer)).toHaveLength(2);
    });

    it("lets a receipt use the older of two open reservations, so the newer one stays", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-19T03:59:00Z");
        await reserveOk(app, buyer, "daily");
        // The player cancelled that payment, and taps Buy again on the next day.
        now = at("2026-03-19T04:01:00Z");
        const today = await reserveOk(app, buyer, "daily");

        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({
            unreserved: false,
            countedAt: at("2026-03-19T03:59:00Z"),
        });
        expect(await reservationsOf(buyer)).toMatchObject([{ firstReservedAt: now }]);
        expect(await productOf(app, buyer, "daily")).toMatchObject({
            soldOut: true,
            reservedUntil: today,
        });

        const second = await pay(app, buyer, "daily");
        expect(await receiptOf(second)).toMatchObject({ unreserved: false, countedAt: now });
        await expectRefused(app, buyer, "daily");
    });

    it("counts a receipt without a usable reservation for when the engine received it", async () => {
        const app = await startApp();
        const [without, tooOld] = [await player(app), await player(app)];
        now = at("2026-03-18T12:00:00Z");
        const paid = await pay(app, without, "daily");
        expect(await receiptOf(paid)).toMatchObject({ unreserved: true, countedAt: now });
        // Past the limit, it is still granted.
        const again = await pay(app, without, "daily");
        expect(await receiptOf(again)).toMatchObject({ unreserved: true, countedAt: now });
        expect(await productOf(app, without, "daily")).toMatchObject({ soldOut: true });
        await expectRefused(app, without, "daily");

        await reserveOk(app, tooOld, "daily");
        now = later(now, MATCH_MS + 1);
        const late = await pay(app, tooOld, "daily");
        expect(await receiptOf(late)).toMatchObject({ unreserved: true, countedAt: now });
        expect(await reservationsOf(tooOld)).toHaveLength(1);
        await expectRefused(app, tooOld, "daily");
    });

    it("counts a repeated receipt once", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        await reserveOk(app, buyer, "weekly");
        const paid = await pay(app, buyer, "weekly");

        now = at("2026-03-19T12:00:00Z");
        await pay(app, buyer, "weekly", paid);
        expect(await receiptOf(paid)).toMatchObject({ countedAt: at("2026-03-18T12:00:00Z") });
        expect(await productOf(app, buyer, "weekly")).toMatchObject({ soldOut: false });
        await reserveOk(app, buyer, "weekly");
    });

    it("keeps a limit without a reset for life", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        await reserveOk(app, buyer, "forever");
        await pay(app, buyer, "forever");

        for (const time of [
            "2026-03-19T04:00:00Z",
            "2026-04-01T04:00:00Z",
            "2027-01-01T04:00:00Z",
        ]) {
            now = at(time);
            expect(await productOf(app, buyer, "forever")).toMatchObject({
                limitResets: null,
                limitResetsAt: null,
                soldOut: true,
            });
            await expectRefused(app, buyer, "forever");
        }
    });

    it("stops the boot for limitResets without a limit", async () => {
        const packFiles = { ...files, products: [product("bad", { limitResets: "daily" })] };

        await expect(startApp({ packFiles })).rejects.toThrow(/limitResets needs a limit/);
    });
});

describe("a refund", () => {
    it("frees a slot in the period the purchase counted for, and nothing in another", async () => {
        const app = await startApp();
        const [sameDay, nextDay] = [await player(app), await player(app)];
        now = at("2026-03-18T12:00:00Z");
        await reserveOk(app, sameDay, "daily");
        const refunded = await pay(app, sameDay, "daily");
        await expectRefused(app, sameDay, "daily");
        expect(await refund(app, refunded)).toMatchObject({ refundedReceipts: 1 });
        await reserveOk(app, sameDay, "daily");

        const yesterday = await pay(app, nextDay, "daily");
        now = at("2026-03-19T12:00:00Z");
        await pay(app, nextDay, "daily");
        expect(await refund(app, yesterday)).toMatchObject({ refundedReceipts: 1 });
        expect(await productOf(app, nextDay, "daily")).toMatchObject({ soldOut: true });
        await expectRefused(app, nextDay, "daily");
    });

    it("of a purchase granted today that counted for yesterday frees nothing today", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-19T03:59:00Z");
        await reserveOk(app, buyer, "daily");
        now = at("2026-03-19T04:01:00Z");
        const countedYesterday = await pay(app, buyer, "daily");
        await reserveOk(app, buyer, "daily");
        await pay(app, buyer, "daily");

        expect(await refund(app, countedYesterday)).toMatchObject({ refundedReceipts: 1 });
        expect(await receiptOf(countedYesterday)).toMatchObject({ status: "voided" });
        await expectRefused(app, buyer, "daily");
    });

    it("that arrives before the grant refuses the receipt, and the reservation keeps its slot", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        const reservedUntil = await reserveOk(app, buyer, "daily");
        expect(await refund(app, "voided-first")).toMatchObject({ refundedReceipts: 0 });

        const refused = await app.inject({
            method: "POST",
            url: `/bases/${buyer.id}/receipts`,
            headers: buyer.headers,
            payload: {
                provider: "fake",
                receipt: { transactionId: "voided-first", productId: "daily" },
            },
        });
        expect(refused.json()).toMatchObject({ error: "RECEIPT_VOIDED" });
        expect(await reservationsOf(buyer)).toHaveLength(1);
        expect(await productOf(app, buyer, "daily")).toMatchObject({
            soldOut: true,
            reservedUntil,
        });

        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({ unreserved: false });
    });
});

describe("the last slot", () => {
    it("holds one reservation when two servers reserve it at once", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        await reserveOk(app, buyer, "weekly");
        await pay(app, buyer, "weekly");

        const answers = await behindBaseLock(database, buyer.id, () => [
            reserve(app, buyer, "weekly"),
            reserve(other, buyer, "weekly"),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(answers[1].json()).toEqual(answers[0].json());
        expect(await reservationsOf(buyer)).toHaveLength(1);
        expect(await productOf(app, buyer, "weekly")).toMatchObject({ soldOut: true });
    });

    it("is decided by the time after the lock: a reserve that waits past the reset holds the new day's", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = at("2026-03-19T03:59:00Z");
        await reserveOk(app, buyer, "daily");
        await pay(app, buyer, "daily");
        await expectRefused(app, buyer, "daily");

        const [waited] = await behindBaseLock(
            database,
            buyer.id,
            () => [reserve(app, buyer, "daily")],
            () => {
                now = at("2026-03-19T04:00:00Z");
            }
        );

        expect(waited.statusCode).toBe(200);
        expect(await reservationsOf(buyer)).toMatchObject([{ firstReservedAt: now }]);
    });
});

describe("a server whose clock is behind, right after the reset", () => {
    const resetAt = at("2026-03-19T04:00:00Z");

    it("doesn't reserve a slot of the old day once one ahead counted a grant in the new one", async () => {
        const [app, behind] = [await startApp(), await startApp({ offset: -BEHIND_MS })];
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        await pay(app, buyer, "daily");

        now = later(resetAt, BEHIND_MS / 2);
        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({ countedAt: now });

        await expectRefused(behind, buyer, "daily");
        expect(await productOf(behind, buyer, "daily")).toMatchObject({
            soldOut: true,
            limitResetsAt: "2026-03-20T04:00:00.000Z",
        });
        // A receipt it takes without a reservation counts in the new day too.
        const third = await pay(behind, buyer, "daily");
        expect(await receiptOf(third)).toMatchObject({ countedAt: now });
    });

    it("refreshes the reservation one ahead made after the reset, and a receipt uses it once", async () => {
        const [app, behind] = [await startApp(), await startApp({ offset: -BEHIND_MS })];
        const buyer = await player(app);
        now = at("2026-03-18T12:00:00Z");
        await reserveOk(app, buyer, "daily");
        await pay(app, buyer, "daily");

        now = later(resetAt, BEHIND_MS / 2);
        await reserveOk(app, buyer, "daily");
        const reservedUntil = await reserveOk(behind, buyer, "daily");
        expect(await reservationsOf(buyer)).toEqual([
            {
                baseId: buyer.id,
                productId: "daily",
                firstReservedAt: now,
                reservedAt: now,
                expiresAt: new Date(reservedUntil),
            },
        ]);

        const paid = await pay(behind, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({ unreserved: false, countedAt: now });
        await expectRefused(app, buyer, "daily");
        await expectRefused(behind, buyer, "daily");
    });

    it("counts its own purchase in the old day when nothing says the new one began", async () => {
        const [app, behind] = [await startApp(), await startApp({ offset: -BEHIND_MS })];
        const buyer = await player(app);
        now = later(resetAt, BEHIND_MS / 2);

        const paid = await pay(behind, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({
            countedAt: later(now, -BEHIND_MS),
        });
        // The old day had room; the new one still has its slot.
        expect(await productOf(app, buyer, "daily")).toMatchObject({ soldOut: false });
        await reserveOk(app, buyer, "daily");
    });
});

/** The pack with only the product `daily`, changed by `extra`. */
const withDaily = (extra: Record<string, unknown>, time: unknown = files.time) => ({
    ...files,
    time,
    products: [product("daily", extra)],
});

/** `daily` as `buyer` sees it under `packFiles`. */
async function entryUnder(packFiles: Record<string, unknown>, buyer: Player) {
    const app = await startApp({ packFiles });
    const entry = await productOf(app, buyer, "daily");
    await app.close();

    return entry;
}

/** Pays for `daily` on Monday 16 March at 12:00, and today, Wednesday 18 March, at 12:00. */
async function boughtMondayAndToday(packFiles: Record<string, unknown>) {
    const app = await startApp({ packFiles });
    const buyer = await player(app);
    now = at("2026-03-16T12:00:00Z");
    await pay(app, buyer, "daily");
    now = at("2026-03-18T12:00:00Z");
    await pay(app, buyer, "daily");
    await app.close();

    return buyer;
}

/** How many grants count now under `change`: the largest limit that shows sold out. */
async function countUnder(change: Record<string, unknown>, buyer: Player) {
    let count = 0;
    while ((await entryUnder(withDaily({ ...change, limit: count + 1 }), buyer))?.soldOut) {
        count += 1;
    }
    return count;
}

describe("a pack update", () => {
    it("counts the grants that the ledger puts in the new kind of period", async () => {
        const forLife = await boughtMondayAndToday(withDaily({ limit: 5 }));
        // Added: only today's.
        expect(await countUnder({ limitResets: "daily" }, forLife)).toBe(1);
        // Added as weekly: the whole week's, also from the days before the update.
        expect(await countUnder({ limitResets: "weekly" }, forLife)).toBe(2);

        const weekly = await boughtMondayAndToday(withDaily({ limit: 5, limitResets: "weekly" }));
        // Removed: every grant ever.
        expect(await countUnder({}, weekly)).toBe(2);
        // Shorter: only today's.
        expect(await countUnder({ limitResets: "daily" }, weekly)).toBe(1);
        // Longer: the whole month's, also from the weeks before.
        now = at("2026-03-23T12:00:00Z");
        expect(await countUnder({ limitResets: "weekly" }, weekly)).toBe(0);
        expect(await countUnder({ limitResets: "monthly" }, weekly)).toBe(2);
    });

    it("applies a raised or lowered limit at once, and never refuses a paid receipt", async () => {
        const buyer = await boughtMondayAndToday(withDaily({ limit: 5, limitResets: "weekly" }));

        const lowered = await startApp({
            packFiles: withDaily({ limit: 1, limitResets: "weekly" }),
        });
        expect(await productOf(lowered, buyer, "daily")).toMatchObject({ soldOut: true });
        await expectRefused(lowered, buyer, "daily");
        const paid = await pay(lowered, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({ status: "granted", unreserved: true });
        await lowered.close();

        // 3 grants this week: one more under a limit of 4.
        const raised = await startApp({
            packFiles: withDaily({ limit: 4, limitResets: "weekly" }),
        });
        expect(await productOf(raised, buyer, "daily")).toMatchObject({ soldOut: false });
        await reserveOk(raised, buyer, "daily");
        expect(await productOf(raised, buyer, "daily")).toMatchObject({ soldOut: true });
    });

    it("counts by another start of the day from the next read on", async () => {
        // 02:00 UTC is on Wednesday with days from midnight, and still Tuesday with days from 04:00.
        const midnight = { dayStartsAtHourUtc: 0, weekStartsOn: "sunday" };
        const daily = { limit: 1, limitResets: "daily" };
        const app = await startApp({ packFiles: withDaily(daily, midnight) });
        const buyer = await player(app);
        now = at("2026-03-18T02:00:00Z");
        await pay(app, buyer, "daily");
        await app.close();

        now = at("2026-03-18T03:59:59.999Z");
        expect(await entryUnder(withDaily(daily), buyer)).toMatchObject({
            soldOut: true,
            limitResetsAt: "2026-03-18T04:00:00.000Z",
        });
        now = at("2026-03-18T04:00:00Z");
        expect(await entryUnder(withDaily(daily), buyer)).toMatchObject({ soldOut: false });
    });

    it("keeps a reservation in the period it was first made in, by the new kind of period", async () => {
        const app = await startApp({ packFiles: withDaily({ limit: 1 }) });
        const buyer = await player(app);
        now = at("2026-03-18T03:59:00Z");
        await reserveOk(app, buyer, "daily");
        await app.close();

        // Added as daily: the reservation for life is Tuesday's, so Wednesday's slot is free.
        now = at("2026-03-18T04:01:00Z");
        const daily = await startApp({ packFiles: withDaily({ limit: 1, limitResets: "daily" }) });
        expect(await productOf(daily, buyer, "daily")).toMatchObject({ soldOut: false });
        await reserveOk(daily, buyer, "daily");
        expect(await reservationsOf(buyer)).toHaveLength(2);
        const paid = await pay(daily, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({ countedAt: at("2026-03-18T03:59:00Z") });
    });
});

describe("maintenance", () => {
    it("keeps every reservation of a product that a receipt can still use", async () => {
        const app = await startApp();
        const buyer = await player(app);
        const firstDay = at("2026-03-10T12:00:00Z");
        now = at("2026-03-01T12:00:00Z");
        await reserveOk(app, buyer, "monthly");
        now = firstDay;
        await reserveOk(app, buyer, "daily");
        now = at("2026-03-11T12:00:00Z");
        await reserveOk(app, buyer, "daily");
        now = at("2026-03-12T12:00:00Z");
        await reserveOk(app, buyer, "daily");
        // First made on the 1st, and reserved again on the 12th: a receipt can still use it.
        await reserveOk(app, buyer, "monthly");
        expect(await reservationsOf(buyer)).toHaveLength(4);

        // Only the first day's is older than 7 days and the margin.
        now = later(firstDay, MATCH_MS + MARGIN_MS + 1);
        expect(await refund(app, "nothing")).toMatchObject({ productReservations: 1 });
        expect(await reservationsOf(buyer)).toMatchObject([
            { productId: "monthly", firstReservedAt: at("2026-03-01T12:00:00Z") },
            { productId: "daily", firstReservedAt: at("2026-03-11T12:00:00Z") },
            { productId: "daily", firstReservedAt: at("2026-03-12T12:00:00Z") },
        ]);

        const paid = await pay(app, buyer, "daily");
        expect(await receiptOf(paid)).toMatchObject({
            unreserved: false,
            countedAt: at("2026-03-11T12:00:00Z"),
        });
        const monthly = await pay(app, buyer, "monthly");
        expect(await receiptOf(monthly)).toMatchObject({
            unreserved: false,
            countedAt: at("2026-03-01T12:00:00Z"),
        });
    });
});

/** What the migration changes: the column, the ledger's indexes and the reservations' key. */
async function migratedShape() {
    const { rows } = await database.execute<{ name: string }>(`
        select column_name as name from information_schema.columns
            where table_name = 'receipts' and column_name = 'counted_at'
        union all
        select indexname from pg_indexes where tablename = 'receipts'
        union all
        select conname from pg_constraint where conname like 'product_reservations_%_pk'
    `);
    return rows.map(({ name }) => name).toSorted();
}

describe("the migration", () => {
    const id = "00000000-0000-0000-0000-000000000001";

    /** The migrations before this one, run on the test's empty database, and this one's SQL. */
    async function upToCountedAt() {
        const history = (await readdir(migrations))
            .filter((name) => name.endsWith(".sql"))
            .toSorted();
        const migration = history.findIndex((name) => name.endsWith("_product_limit_resets.sql"));
        expect(migration).toBeGreaterThan(0);
        for (const file of history.slice(0, migration)) {
            await database.execute(await readFile(join(migrations, file), "utf8"));
        }
        await database.execute(`
            INSERT INTO worlds (id, number, name, opened_at) VALUES ('${id}', 1, 'one', now());
            INSERT INTO accounts (id, name, created_at) VALUES ('${id}', 'a', now());
            INSERT INTO bases (id, account_id, name, resources, resources_at, buildings, x, y,
                version, home_world_id)
                VALUES ('${id}', '${id}', 'a', '{}', now(), '{}', 0, 0, 0, '${id}');
            INSERT INTO product_reservations
                (base_id, product_id, first_reserved_at, reserved_at, expires_at)
                VALUES ('${id}', 'daily', now(), now(), now());
        `);

        return readFile(join(migrations, history[migration]), "utf8");
    }

    it("refuses a database with receipts and says to empty it, changing nothing", async () => {
        const sql = await upToCountedAt();
        await database.execute(`
            INSERT INTO receipts (provider, transaction_id, status, product_id, account_id,
                base_id, granted_at, amounts, items, event_points, quest_progress)
                VALUES ('fake', 'old', 'granted', 'daily', '${id}', '${id}', now(),
                    '{}', '{}', '[]', '[]');
        `);
        const before = await migratedShape();
        expect(before).not.toContain("counted_at");

        await expect(database.execute(sql)).rejects.toMatchObject({
            cause: {
                message: expect.stringContaining("empty the database before this migration"),
            },
        });
        expect(await migratedShape()).toEqual(before);
    });

    it("migrates a database without receipts, and keeps its reservations", async () => {
        const sql = await upToCountedAt();

        await database.execute(sql);

        expect(await migratedShape()).toEqual([
            "counted_at",
            "product_reservations_base_id_product_id_first_reserved_at_pk",
            "receipts_base_product_status_counted_idx",
            "receipts_provider_transaction_id_pk",
        ]);
        const { rows } = await database.execute(`select product_id from product_reservations`);
        expect(rows).toEqual([{ product_id: "daily" }]);
    });
});
