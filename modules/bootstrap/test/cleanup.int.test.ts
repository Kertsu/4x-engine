import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    DEFAULT_DATABASE_LIMITS,
    PgUnitOfWork,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { startGooglePlayStub } from "./google-play-stub.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    insertOldRows,
    startPostgres,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** One spawn on one map has rows, and a step for each other table. */
const STEPS = 1 + 6;

/** A session that waits for the work lock alone, as cleanup and refunds do. */
const WAITS_ALONE = "wait_event = 'advisory' and query like '%pg_advisory_xact_lock(%'";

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

async function startApp(
    config: Partial<AppConfig> = {},
    receipts?: FakeReceiptProvider
): Promise<FastifyInstance> {
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            maintenanceToken: "maintenance",
            ...config,
        },
        receipts
    );
    onTestFinished(() => app.close());

    return app;
}

const prune = (app: FastifyInstance) =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

const signUp = (app: FastifyInstance) =>
    app.inject({ method: "POST", url: "/accounts", payload: {} });

/** A player with a base. */
async function player(app: FastifyInstance) {
    const { accountId, headers } = await createAccount(app);
    const { id } = (await app.inject({ method: "POST", url: "/bases", headers })).json();

    return {
        id: String(id),
        accountId,
        headers,
        read: () => app.inject({ method: "GET", url: `/bases/${id}`, headers }),
    };
}

/** A sign-up that stays in progress, holding its share of the work lock, until `finish`. */
async function startSlowRequest(app: FastifyInstance) {
    const blocker = await database.$client.connect();
    await blocker.query("begin; lock table accounts in exclusive mode");
    let finished = false;
    const request = signUp(app).then((answer) => {
        finished = true;
        return answer;
    });
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    return {
        isRunning: () => !finished,
        async finish() {
            await blocker.query("rollback");
            blocker.release();
            expect((await request).statusCode).toBe(201);
        },
    };
}

it("gives way to a slow request, then carries on with the later steps", async () => {
    const app = await startApp({ databaseLimits: { lockMs: 30_000 } });
    const { id, read } = await player(app);
    await insertOldRows(database, id);
    const slow = await startSlowRequest(app);

    const pass = prune(app);
    await expectSessions(database, WAITS_ALONE, 1);
    // It queues behind the first step, the one for node-1, so its answer means that gave up.
    expect((await read()).statusCode).toBe(200);
    expect(slow.isRunning()).toBe(true);
    await slow.finish();

    const counts = await pass;
    expect(counts.statusCode).toBe(200);
    expect(counts.json()).toMatchObject({ nodeArrivals: 0, memberships: 1 });
    expect(counts.json().skippedSteps).toBeGreaterThanOrEqual(1);
    expect(counts.json().skippedSteps).toBeLessThan(STEPS);

    expect((await prune(app)).json()).toMatchObject({
        nodeArrivals: 1,
        memberships: 0,
        skippedSteps: 0,
    });
});

it("finishes a pass that gave way at every step", async () => {
    const app = await startApp({ databaseLimits: { lockMs: 200 } });
    await insertOldRows(database, (await player(app)).id);
    const holder = await database.$client.connect();
    await holder.query("select pg_advisory_lock_shared(4000000001)");

    const answer = await prune(app);
    await holder.query("select pg_advisory_unlock_shared(4000000001)");
    holder.release();

    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({
        nodeArrivals: 0,
        memberships: 0,
        skippedSteps: STEPS,
    });
});

it("shortens only the wait for the work lock", async () => {
    const lockLimit = await new PgUnitOfWork(database).tryAlone(async ({ accounts }) => {
        const db: Connection["db"] = Reflect.get(accounts, "db");
        return (await db.execute("show lock_timeout")).rows;
    });

    expect(lockLimit).toEqual([{ lock_timeout: "5s" }]);
});

it("lets one query take as long as the transaction may", async () => {
    const limits = { ...DEFAULT_DATABASE_LIMITS, queryMs: 300 };

    const done = await new PgUnitOfWork(database, limits).tryAlone(async ({ accounts }) => {
        const db: Connection["db"] = Reflect.get(accounts, "db");
        await db.execute("select pg_sleep(1)");
        return true;
    });

    expect(done).toBe(true);
});

/** A shop on the fake provider, with a buyer who has bought and voided each of `orders`. */
async function startShop(orders: Array<string>) {
    const packDir = await copyFixturePack();
    onTestFinished(() => rm(packDir, { recursive: true, force: true }));
    await writeFile(
        join(packDir, "products.json"),
        JSON.stringify([{ id: "pack", reward: { resources: { alpha: 5 } } }])
    );
    const receipts = new FakeReceiptProvider();
    const start = (lockMs?: number) =>
        startApp(
            {
                contentPackDir: packDir,
                receiptsFake: true,
                databaseLimits: lockMs === undefined ? {} : { lockMs },
            },
            receipts
        );

    const app = await start(1000);
    const { id, headers } = await player(app);
    for (const transactionId of orders) {
        const granted = await app.inject({
            method: "POST",
            url: `/bases/${id}/receipts`,
            headers,
            payload: { provider: "fake", receipt: { transactionId, productId: "pack" } },
        });
        expect(granted.statusCode).toBe(200);
        receipts.void(transactionId, new Date());
    }

    return { app, start };
}

async function receiptStatuses(): Promise<Array<string>> {
    const { receipts } = schema;
    const rows = await database
        .select({ status: receipts.status })
        .from(receipts)
        .orderBy(receipts.transactionId);
    return rows.map(({ status }) => status);
}

it("keeps a refund that timed out for the next pass", async () => {
    const { app } = await startShop(["order-1"]);
    const holder = await database.$client.connect();
    await holder.query("select pg_advisory_lock_shared(4000000001)");

    const busy = await prune(app);
    await holder.query("select pg_advisory_unlock_shared(4000000001)");
    holder.release();

    expect(busy.json()).toMatchObject({ error: "SERVER_BUSY" });
    expect(await receiptStatuses()).toEqual(["granted"]);
    expect((await prune(app)).json()).toMatchObject({ refundedReceipts: 1 });
    expect(await receiptStatuses()).toEqual(["voided"]);
    expect((await prune(app)).json()).toMatchObject({ refundedReceipts: 0 });
});

it("stops between two refunds when the server stops, and the next pass does the rest", async () => {
    const { app, start } = await startShop(["order-1", "order-2"]);
    const blocker = await database.$client.connect();
    // It holds up the first refund, not the look at which ones the engine has already.
    await blocker.query("begin; lock table receipts in exclusive mode");
    await app.close();

    const stopping = await start();
    const pass = prune(stopping);
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    const closed = stopping.close();
    // Fastify accepts no injected request any more once it closes.
    await expect
        .poll(
            () =>
                signUp(stopping).then(
                    () => "open",
                    () => "closed"
                ),
            WAIT
        )
        .toBe("closed");
    await blocker.query("rollback");
    blocker.release();

    const answer = await pass;
    await closed;
    expect(answer.statusCode).toBe(503);
    expect(answer.json()).toMatchObject({ error: "SERVER_STOPPING" });
    expect(await receiptStatuses()).toEqual(["voided", "granted"]);

    expect((await prune(await start())).json()).toMatchObject({ refundedReceipts: 1 });
    expect(await receiptStatuses()).toEqual(["voided", "voided"]);
});

it("skips a provider that can't ask its store for refunds, and still polls the next", async () => {
    const receipts = new FakeReceiptProvider();
    const poll = vi.spyOn(receipts, "listVoided").mockResolvedValue(null);
    const play = await startGooglePlayStub(({ url }) => ({
        body: url.pathname === "/token" ? { access_token: "play-token", expires_in: 3600 } : {},
    }));
    onTestFinished(() => play.close());
    const app = await startApp({ receiptsFake: true, googlePlay: play.config }, receipts);

    const pass = await prune(app);

    expect(pass.statusCode).toBe(200);
    expect(pass.json()).toMatchObject({ refundedReceipts: 0 });
    expect(poll).toHaveBeenCalledExactlyOnceWith(null);
    expect(await database.select().from(schema.receiptVoidCursors)).toMatchObject([
        { provider: "google-play" },
    ]);
});

it("keeps the connection pool open until the step in progress has ended", async () => {
    const blocker = await database.$client.connect();
    onTestFinished(() => blocker.release());
    // It makes the tables.
    await startApp();
    // Every pass saves how far it read the store's refunds: this one has to wait for it.
    await blocker.query("begin; lock table receipt_void_cursors in exclusive mode");
    const app = await startApp({ receiptsFake: true, pruneIntervalMs: 50 });
    await expectSessions(database, "wait_event_type = 'Lock'", 1);

    const closed = app.close();
    await expect
        .poll(
            () =>
                signUp(app).then(
                    () => "open",
                    () => "closed"
                ),
            WAIT
        )
        .toBe("closed");
    await expectSessions(database, "wait_event_type = 'Lock'", 1);
    await blocker.query("rollback");
    await closed;

    expect(await database.select().from(schema.receiptVoidCursors)).toHaveLength(1);
});

it("keeps the alliance history that a waiting arrival may ask about", async () => {
    const app = await startApp();
    const { id } = await player(app);
    // Among them a stint that ended on 31 December 2019.
    await insertOldRows(database, id);
    // Of a kind this server doesn't know, so it stays.
    const arrival = { id: crypto.randomUUID(), kind: "other", rank: 30 };
    const dueAt = new Date("2019-12-31");
    await database.insert(schema.arrivals).values({ ...arrival, dueAt });

    expect((await prune(app)).json()).toMatchObject({ memberships: 0 });

    // It ended before this one is due, which therefore can't ask about it.
    await database.update(schema.arrivals).set({ dueAt: new Date("2020-01-01") });
    expect((await prune(app)).json()).toMatchObject({ memberships: 1 });
});
