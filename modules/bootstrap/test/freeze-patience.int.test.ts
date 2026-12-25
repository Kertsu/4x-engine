import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createServices, DomainEventBus } from "@4x-engine/application";
import { addSeconds, SETTLE_PATIENCE_SECONDS } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { createApp, TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = new Date("2026-01-01T00:00:00Z");
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A due window that scores receipts, a base in it that never settles, and a store to poll. */
async function dueWindow() {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "events.json");
    const receiptEvent = {
        id: "receipt-event",
        durationSeconds: 60,
        rules: [{ on: "receipt.granted", points: 1 }],
        tiers: [{ points: 1, reward: { resources: { alpha: 1 } } }],
    };
    const events = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify([...events, receiptEvent]));
    const clock = { now: () => now };
    const app = await createApp({
        databaseUrl,
        authSecret: "test",
        contentPackDir: directory,
        clock,
        adminToken: "admin",
    });
    onTestFinished(() => app.close());
    const store = new FakeReceiptProvider();
    const { freezer } = createServices({
        pack: loadContentPack(directory),
        packIdentity: unbootedPack,
        clock,
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(database),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        receiptProviders: new Map([["fake", store]]),
    });
    const opened = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        payload: { templateId: "receipt-event", startsAt: now.toISOString() },
    });
    expect(opened.statusCode).toBe(201);
    const { headers } = await createAccount(app);
    const { id } = (await app.inject({ method: "POST", url: "/bases", headers })).json();
    const building = await app.inject({
        method: "POST",
        url: `/bases/${id}/builds`,
        headers: { ...headers, "idempotency-key": randomUUID() },
        payload: { buildingId: "storehouse" },
    });
    expect(building.statusCode).toBe(201);
    await database.execute(`
        create function broken() returns trigger language plpgsql as
            $$ begin raise exception 'broken'; end $$;
        create trigger broken before update on bases for each row execute function broken();
    `);
    now = addSeconds(now, 3600);

    return { freezer, store, baseId: String(id) };
}

it("counts the patience for a base that fails to settle also while the store can't be asked", async () => {
    const { freezer, store, baseId } = await dueWindow();
    const down = vi.spyOn(store, "listVoided").mockRejectedValue(new Error("store down"));

    expect(await freezer.freezeDue()).toMatchObject({
        frozenWindows: 0,
        newFailures: [{ baseId }],
    });
    down.mockRestore();
    now = addSeconds(now, SETTLE_PATIENCE_SECONDS);

    expect(await freezer.freezeDue()).toMatchObject({
        frozenWindows: 1,
        skippedBases: [{ baseIds: [baseId] }],
    });
});

it("doesn't ask the store while a window waits for a base that fails to settle", async () => {
    const { freezer, store } = await dueWindow();
    const asked = vi.spyOn(store, "listVoided");

    for (let pass = 0; pass < 5; pass++) {
        expect(await freezer.freezeDue()).toMatchObject({ frozenWindows: 0, waitingWindows: 1 });
        now = addSeconds(now, 5);
    }

    expect(asked).toHaveBeenCalledTimes(0);
});
