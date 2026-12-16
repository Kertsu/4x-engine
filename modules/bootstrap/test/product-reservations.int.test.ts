import { rm } from "node:fs/promises";

import { addSeconds, MS_PER_DAY, MS_PER_HOUR } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock, expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
const LIFETIME_SECONDS = 60;
/** The longest a reservation may last: as long as a receipt can still use it. */
const LONG_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
const MARGIN_MS = MS_PER_HOUR;
const MATCH_MS = 7 * MS_PER_DAY;

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

/** A reserve that waits for a reservation another transaction deletes. */
const WAITS_FOR_RESERVATION = `wait_event_type = 'Lock' and query like '%"product_reservations"%'`;

/** A session that waits for the work lock, as a refund does while a request runs. */
const WAITS_ALONE = "wait_event = 'advisory' and query like '%pg_advisory_xact_lock(%'";

const files = {
    resources: [{ id: "gems", premium: true }],
    buildings: [{ id: "hall", levels: [{ buildSeconds: 60 }] }],
    products: [
        {
            id: "limited",
            limit: 1,
            reservationSeconds: LIFETIME_SECONDS,
            reward: { resources: { gems: 10 } },
        },
        {
            id: "gated",
            requires: { levels: [{ buildingId: "hall", level: 1 }] },
            reward: { resources: { gems: 20 } },
        },
        {
            id: "long",
            reservationSeconds: LONG_LIFETIME_SECONDS,
            reward: { resources: { gems: 30 } },
        },
    ],
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;
let fakeReceipts: FakeReceiptProvider;

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await createPack(files);
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    if (contentPackDir) {
        await rm(contentPackDir, { recursive: true, force: true });
    }
});

beforeEach(async () => {
    now = start;
    fakeReceipts = new FakeReceiptProvider();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            maintenanceToken: "maintenance",
            receiptsFake: true,
            clock: { now: () => now },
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

function submit(
    app: FastifyInstance,
    { id, headers }: Player,
    productId: string,
    transactionId: string
) {
    return app.inject({
        method: "POST",
        url: `/bases/${id}/receipts`,
        headers,
        payload: { provider: "fake", receipt: { transactionId, productId } },
    });
}

async function products(app: FastifyInstance, { id, headers }: Player) {
    const listed = await app.inject({ url: `/bases/${id}/products`, headers });
    expect(listed.statusCode).toBe(200);

    return Object.fromEntries(
        listed
            .json<{ products: Array<{ id: string }> }>()
            .products.map((product) => [product.id, product])
    );
}

function prune(app: FastifyInstance) {
    return app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
}

const reservationsOf = ({ id }: Player) =>
    new PgUnitOfWork(database).run(({ receipts }) => receipts.reservationsOf(id));

const receiptOf = (transactionId: string) =>
    new PgUnitOfWork(database).run(({ receipts }) =>
        receipts.find({ provider: "fake", transactionId })
    );

/** Holds the base's lock, sends `first` and then `second`, and lets them go in that order. */
async function inTurn<First, Second>(
    { id }: Player,
    first: () => Promise<First>,
    second: () => Promise<Second>
): Promise<[First, Second]> {
    const transactions = new PgUnitOfWork(database);
    let answers: [Promise<First>, Promise<Second>] | undefined;
    await transactions.run(async ({ bases }) => {
        await bases.findByIdForUpdate(id);
        const firstAnswer = first();
        await expectRowLockWaiters(database, "bases", 1);
        answers = [firstAnswer, second()];
        await expectRowLockWaiters(database, "bases", 2);
    });

    return [await answers![0], await answers![1]];
}

const later = (seconds: number) => addSeconds(now, seconds).toISOString();

describe("reserving a product", () => {
    it("checks the product, its prerequisites and its limit", async () => {
        const app = await startApp();
        const buyer = await player(app);
        const other = await player(app);

        const unknown = await reserve(app, buyer, "missing");
        expect(unknown.statusCode).toBe(404);
        expect(unknown.json()).toMatchObject({ error: "NOT_FOUND" });
        const foreign = await reserve(app, { ...other, headers: buyer.headers }, "limited");
        expect(foreign.statusCode).toBe(404);
        const locked = await reserve(app, buyer, "gated");
        expect(locked.statusCode).toBe(403);
        expect(locked.json()).toMatchObject({ error: "OFFER_LOCKED" });

        await new PgUnitOfWork(database).run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(buyer.id))!;
            await bases.update({ ...base, buildings: { hall: [1] } });
        });
        const unlocked = await reserve(app, buyer, "gated");
        expect(unlocked.statusCode).toBe(200);
        // Without reservationSeconds, a reservation lasts 15 minutes.
        expect(unlocked.json()).toEqual({ productId: "gated", reservedUntil: later(900) });

        const first = await reserve(app, buyer, "limited");
        expect(first.statusCode).toBe(200);
        expect(first.json()).toEqual({ productId: "limited", reservedUntil: later(60) });
        expect((await submit(app, buyer, "limited", "sale-1")).statusCode).toBe(200);
        const full = await reserve(app, buyer, "limited");
        expect(full.statusCode).toBe(409);
        expect(full.json()).toMatchObject({ error: "PURCHASE_LIMIT_REACHED" });
        expect((await reservationsOf(buyer)).map(({ productId }) => productId)).toEqual(["gated"]);
    });

    it("shows soldOut and reservedUntil, and frees the slot when the reservation expires", async () => {
        const app = await startApp();
        const buyer = await player(app);
        expect((await products(app, buyer)).limited).toMatchObject({
            limit: 1,
            reservationSeconds: LIFETIME_SECONDS,
            soldOut: false,
            reservedUntil: null,
        });
        expect((await products(app, buyer)).gated).toMatchObject({
            reservationSeconds: 900,
            locked: true,
            reservedUntil: null,
        });

        const reservedUntil = (await reserve(app, buyer, "limited")).json().reservedUntil;
        now = addSeconds(now, LIFETIME_SECONDS - 1);
        expect((await products(app, buyer)).limited).toMatchObject({
            soldOut: true,
            reservedUntil,
        });

        now = addSeconds(now, 1);
        expect((await products(app, buyer)).limited).toMatchObject({
            soldOut: false,
            reservedUntil: null,
        });
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);
    });

    it("refreshes the same reservation, and keeps when it was first made while it's active", async () => {
        const app = await startApp();
        const buyer = await player(app);
        const key = crypto.randomUUID();
        const first = await reserve(app, buyer, "limited", key);
        const firstReservedAt = now;

        now = addSeconds(now, 30);
        const again = await reserve(app, buyer, "limited");
        expect(again.statusCode).toBe(200);
        expect(again.json()).toEqual({ productId: "limited", reservedUntil: later(60) });
        expect(await reservationsOf(buyer)).toEqual([
            {
                baseId: buyer.id,
                productId: "limited",
                firstReservedAt,
                reservedAt: now,
                expiresAt: addSeconds(now, 60),
            },
        ]);

        // A repeat of the first action gets its answer, even once that has expired.
        now = addSeconds(now, 2 * LIFETIME_SECONDS);
        const repeat = await reserve(app, buyer, "limited", key);
        expect(repeat.statusCode).toBe(200);
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        expect((await reservationsOf(buyer))[0].reservedAt).toEqual(addSeconds(start, 30));

        // Once expired, reserving again starts a new one in the same row.
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);
        expect(await reservationsOf(buyer)).toEqual([
            {
                baseId: buyer.id,
                productId: "limited",
                firstReservedAt: now,
                reservedAt: now,
                expiresAt: addSeconds(now, 60),
            },
        ]);
    });
});

describe("the last slot", () => {
    it("holds one reservation when two servers reserve it at once", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);

        const answers = await behindBaseLock(database, buyer.id, () => [
            reserve(app, buyer, "limited"),
            reserve(other, buyer, "limited"),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(answers[1].json()).toEqual(answers[0].json());
        expect(await reservationsOf(buyer)).toHaveLength(1);
        expect((await products(app, buyer)).limited).toMatchObject({ soldOut: true });
    });

    it("goes to a receipt that gets the base's lock before a reserve", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);

        const [granted, reserved] = await inTurn(
            buyer,
            () => submit(app, buyer, "limited", "first"),
            () => reserve(other, buyer, "limited")
        );

        expect(granted.statusCode).toBe(200);
        expect(reserved.statusCode).toBe(409);
        expect(reserved.json()).toMatchObject({ error: "PURCHASE_LIMIT_REACHED" });
        expect(await receiptOf("first")).toMatchObject({ unreserved: true });
        expect(await reservationsOf(buyer)).toEqual([]);
    });

    it("is used by a receipt that gets the base's lock after the reserve", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);

        const [reserved, granted] = await inTurn(
            buyer,
            () => reserve(app, buyer, "limited"),
            () => submit(other, buyer, "limited", "second")
        );

        expect(reserved.statusCode).toBe(200);
        expect(granted.statusCode).toBe(200);
        expect(await receiptOf("second")).toMatchObject({ unreserved: false });
        expect(await reservationsOf(buyer)).toEqual([]);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(409);
    });

    it("is freed by a refund, which waits for a reserve in progress", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);
        expect((await submit(app, buyer, "limited", "refunded")).statusCode).toBe(200);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(409);
        fakeReceipts.void("refunded", now);

        let pass: ReturnType<typeof prune> | undefined;
        const [answer] = await behindBaseLock(
            database,
            buyer.id,
            () => [reserve(other, buyer, "limited")],
            async () => {
                pass = prune(app);
                await expectSessions(database, WAITS_ALONE, 1);
            }
        );
        // The refund waited for the reserve, which still counted the grant.
        expect(answer.statusCode).toBe(409);
        expect((await pass!).json()).toMatchObject({ refundedReceipts: 1 });

        const freed = await reserve(other, buyer, "limited");
        expect(freed.statusCode).toBe(200);
    });

    it("decides by the time after the lock: a reservation that expires meanwhile starts again", async () => {
        const app = await startApp();
        const buyer = await player(app);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);
        const expiry = addSeconds(now, LIFETIME_SECONDS);

        const [answer] = await behindBaseLock(
            database,
            buyer.id,
            () => [reserve(app, buyer, "limited")],
            () => {
                now = addSeconds(expiry, 1);
            }
        );

        expect(answer.json()).toEqual({ productId: "limited", reservedUntil: later(60) });
        expect(await reservationsOf(buyer)).toMatchObject([
            { firstReservedAt: now, reservedAt: now },
        ]);
    });
});

describe("a receipt", () => {
    it("uses the base's reservation up to 7 days old, even expired, and only once", async () => {
        const app = await startApp();
        const buyer = await player(app);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);

        now = new Date(now.getTime() + MATCH_MS);
        const granted = await submit(app, buyer, "limited", "slow");
        expect(granted.statusCode).toBe(200);
        expect(granted.json()).toMatchObject({ status: "granted", amounts: { gems: 10 } });
        expect(await receiptOf("slow")).toMatchObject({ unreserved: false });
        expect(await reservationsOf(buyer)).toEqual([]);

        const replay = await submit(app, buyer, "limited", "slow");
        expect(replay.json()).toEqual(granted.json());
        expect(await receiptOf("slow")).toMatchObject({ unreserved: false });

        // Past the limit, and with no reservation left: the player paid, so it's granted.
        const second = await submit(app, buyer, "limited", "second");
        expect(second.statusCode).toBe(200);
        expect(second.json()).toMatchObject({ status: "granted", amounts: { gems: 10 } });
        expect(await receiptOf("second")).toMatchObject({ unreserved: true });
    });

    it("uses a reservation of the longest lifetime when paid just before it ends", async () => {
        const app = await startApp();
        const buyer = await player(app);
        const reserved = await reserve(app, buyer, "long");
        expect(reserved.json()).toEqual({
            productId: "long",
            reservedUntil: later(LONG_LIFETIME_SECONDS),
        });

        now = addSeconds(now, LONG_LIFETIME_SECONDS - 1);
        expect((await products(app, buyer)).long).toMatchObject({
            reservationSeconds: LONG_LIFETIME_SECONDS,
            reservedUntil: reserved.json().reservedUntil,
        });
        expect((await submit(app, buyer, "long", "just-in-time")).statusCode).toBe(200);

        expect(await receiptOf("just-in-time")).toMatchObject({ unreserved: false });
        expect(await reservationsOf(buyer)).toEqual([]);
    });

    it("is granted without a reservation, also for a locked product, and marked unreserved", async () => {
        const app = await startApp();
        const buyer = await player(app);

        const granted = await submit(app, buyer, "gated", "no-reservation");

        expect(granted.statusCode).toBe(200);
        expect(granted.json()).toMatchObject({ status: "granted", amounts: { gems: 20 } });
        expect(await receiptOf("no-reservation")).toMatchObject({
            status: "granted",
            unreserved: true,
        });
    });

    it("doesn't use a reservation older than 7 days by the server's clock", async () => {
        const app = await startApp();
        const buyer = await player(app);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);

        now = new Date(now.getTime() + MATCH_MS + 1);
        expect((await submit(app, buyer, "limited", "late")).statusCode).toBe(200);

        expect(await receiptOf("late")).toMatchObject({ unreserved: true });
        expect(await reservationsOf(buyer)).toHaveLength(1);
    });

    it("decides by the time after the lock whether a reservation is still within 7 days", async () => {
        const app = await startApp();
        const buyer = await player(app);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);
        now = new Date(now.getTime() + MATCH_MS);

        const [granted] = await behindBaseLock(
            database,
            buyer.id,
            () => [submit(app, buyer, "limited", "waited")],
            () => {
                now = new Date(now.getTime() + 1);
            }
        );

        expect(granted.statusCode).toBe(200);
        expect(await receiptOf("waited")).toMatchObject({ unreserved: true });
    });

    it("uses one reservation once when two servers grant two receipts at once", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const buyer = await player(app);
        expect((await reserve(app, buyer, "limited")).statusCode).toBe(200);

        const answers = await behindBaseLock(database, buyer.id, () => [
            submit(app, buyer, "limited", "one"),
            submit(other, buyer, "limited", "two"),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        const flags = [(await receiptOf("one"))!.unreserved, (await receiptOf("two"))!.unreserved];
        expect(new Set(flags)).toEqual(new Set([false, true]));
    });
});

describe("maintenance", () => {
    it("keeps the reservations a receipt can still use", async () => {
        const app = await startApp();
        const [old, recent, longest] = [await player(app), await player(app), await player(app)];
        expect((await reserve(app, old, "limited")).statusCode).toBe(200);
        expect((await reserve(app, longest, "long")).statusCode).toBe(200);
        now = new Date(now.getTime() + 2 * MS_PER_HOUR);
        expect((await reserve(app, recent, "limited")).statusCode).toBe(200);
        // No pack can make a reservation outlast the 7 days, but one that did would still hold
        // its slot, so it stays.
        await database.execute(`
            insert into product_reservations
                (base_id, product_id, first_reserved_at, reserved_at, expires_at)
            values ('${recent.id}', 'active', '${start.toISOString()}',
                '${start.toISOString()}', '${new Date(start.getTime() + 2 * MATCH_MS).toISOString()}')
        `);

        // `old` and `longest` were reserved 7 days and the margin ago, `recent` wasn't.
        now = new Date(start.getTime() + MATCH_MS + MARGIN_MS);
        expect((await prune(app)).json()).toMatchObject({ productReservations: 0 });
        now = new Date(now.getTime() + 1);
        expect((await prune(app)).json()).toMatchObject({ productReservations: 2 });

        expect(await reservationsOf(old)).toEqual([]);
        expect(await reservationsOf(longest)).toEqual([]);
        expect((await reservationsOf(recent)).map(({ productId }) => productId).toSorted()).toEqual(
            ["active", "limited"]
        );
        expect((await submit(app, recent, "limited", "kept")).statusCode).toBe(200);
        expect(await receiptOf("kept")).toMatchObject({ unreserved: false });
    });

    it("never fails a reserve or a receipt that meets a prune of its reservation", async () => {
        const app = await startApp();
        const [paying, waiting] = [await player(app), await player(app)];
        expect((await reserve(app, paying, "limited")).statusCode).toBe(200);
        expect((await reserve(app, waiting, "limited")).statusCode).toBe(200);
        now = new Date(start.getTime() + MATCH_MS + MARGIN_MS + 1);
        const cut = {
            reservedBefore: new Date(now.getTime() - MATCH_MS - MARGIN_MS),
            expiredBefore: new Date(now.getTime() - MARGIN_MS),
            limit: 2,
        };

        let reserved: ReturnType<typeof reserve> | undefined;
        await new PgUnitOfWork(database).run(async ({ receipts }) => {
            // Deleted, but not committed: the rows stay locked until the end.
            expect(await receipts.pruneReservations(cut)).toBe(2);

            const granted = await submit(app, paying, "limited", "while-pruned");
            expect(granted.statusCode).toBe(200);
            reserved = reserve(app, waiting, "limited");
            await expectSessions(database, WAITS_FOR_RESERVATION, 1);
        });

        expect(await receiptOf("while-pruned")).toMatchObject({ unreserved: true });
        const answer = await reserved!;
        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({ productId: "limited", reservedUntil: later(60) });
        expect(await reservationsOf(waiting)).toMatchObject([
            { firstReservedAt: now, reservedAt: now },
        ]);
    });

    it("deletes in batches beside requests", async () => {
        const app = await startApp();
        const buyer = await player(app);
        await database.execute(`
            insert into product_reservations
                (base_id, product_id, first_reserved_at, reserved_at, expires_at)
            select '${buyer.id}', 'old-' || n, '${start.toISOString()}',
                '${start.toISOString()}', '${start.toISOString()}'
            from generate_series(1, 2500) n
        `);
        now = new Date(start.getTime() + MATCH_MS + MARGIN_MS + 1);

        // A request in progress holds up the steps that run alone, but not this one.
        await new PgUnitOfWork(database).run(async () => {
            const pass = (await prune(app)).json();
            expect(pass).toMatchObject({ productReservations: 2500 });
            expect(pass.skippedSteps).toBeGreaterThan(0);
        });
        expect(await reservationsOf(buyer)).toEqual([]);
    });
});
