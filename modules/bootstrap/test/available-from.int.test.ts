import { rm } from "node:fs/promises";

import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const start = new Date("2026-01-01T00:00:00Z");
/** When the timed product and quest start. */
const startsAt = new Date("2026-01-01T12:00:00Z");
const justBefore = new Date(startsAt.getTime() - 1);

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

const files = {
    resources: [{ id: "gems", premium: true }],
    buildings: [],
    products: [
        { id: "always", reward: { resources: { gems: 1 } } },
        {
            id: "later",
            availableFrom: startsAt.toISOString(),
            reward: { resources: { gems: 100 } },
        },
    ],
    quests: {
        quests: [
            {
                id: "buyer",
                reset: "none",
                availableFrom: "2026-01-01T13:00:00+01:00",
                steps: [
                    {
                        count: { on: "receipt.granted", points: 1 },
                        target: 1,
                        reward: { resources: { gems: 5 } },
                    },
                ],
            },
        ],
    },
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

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
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function startApp(): Promise<FastifyInstance> {
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            maintenanceToken: "maintenance",
            receiptsFake: true,
            clock: { now: () => now },
            databaseLimits: PATIENT,
        },
        new FakeReceiptProvider()
    );
    onTestFinished(() => app.close());

    return app;
}

type Player = { id: string; headers: Record<string, string> };

async function player(app: FastifyInstance): Promise<Player> {
    const { headers } = await createAccount(app, "buyer");
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { id: String(founded.json().id), headers };
}

function reserve(app: FastifyInstance, { id, headers }: Player, productId: string) {
    return app.inject({
        method: "POST",
        url: `/bases/${id}/products/${productId}/reserve`,
        headers: { ...headers, "idempotency-key": crypto.randomUUID() },
    });
}

function submit(app: FastifyInstance, { id, headers }: Player, productId: string) {
    return app.inject({
        method: "POST",
        url: `/bases/${id}/receipts`,
        headers,
        payload: { provider: "fake", receipt: { transactionId: crypto.randomUUID(), productId } },
    });
}

async function productIds(app: FastifyInstance, { id, headers }: Player) {
    const listed = await app.inject({ url: `/bases/${id}/products`, headers });
    expect(listed.statusCode).toBe(200);

    return listed.json<{ products: Array<{ id: string }> }>().products.map((product) => product.id);
}

async function quests(app: FastifyInstance, { id, headers }: Player) {
    const listed = await app.inject({ url: `/bases/${id}/quests`, headers });
    expect(listed.statusCode).toBe(200);

    return listed.json<{ quests: Array<{ questId: string; steps: Array<{ points: number }> }> }>()
        .quests;
}

function claim(app: FastifyInstance, { id, headers }: Player) {
    return app.inject({
        method: "POST",
        url: `/bases/${id}/quests/buyer/claim`,
        headers: { ...headers, "idempotency-key": crypto.randomUUID() },
        payload: { step: 0 },
    });
}

describe("a product with availableFrom", () => {
    it("is hidden and can't be reserved until the instant, but a receipt for it grants", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = justBefore;

        expect(await productIds(app, buyer)).toEqual(["always"]);
        const early = await reserve(app, buyer, "later");
        expect(early.statusCode).toBe(409);
        expect(early.json()).toMatchObject({ error: "OFFER_UNAVAILABLE" });
        const paid = await submit(app, buyer, "later");
        expect(paid.statusCode).toBe(200);
        expect(paid.json()).toMatchObject({ status: "granted", amounts: { gems: 100 } });

        now = startsAt;
        const listed = await app.inject({
            url: `/bases/${buyer.id}/products`,
            headers: buyer.headers,
        });
        expect(listed.json().products).toMatchObject([
            { id: "always", availableFrom: null },
            { id: "later", availableFrom: startsAt.toISOString() },
        ]);
        expect((await reserve(app, buyer, "later")).statusCode).toBe(200);
    });

    it("decides a reserve by the time after the base's lock", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = justBefore;

        const [answer] = await behindBaseLock(
            database,
            buyer.id,
            () => [reserve(app, buyer, "later")],
            () => {
                now = startsAt;
            }
        );

        expect(answer.statusCode).toBe(200);
    });
});

describe("a quest with availableFrom", () => {
    it("is hidden and gains nothing until the instant, then counts from it", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = justBefore;

        expect(await quests(app, buyer)).toEqual([]);
        expect((await submit(app, buyer, "always")).statusCode).toBe(200);
        const early = await claim(app, buyer);
        expect(early.statusCode).toBe(409);
        expect(early.json()).toMatchObject({ error: "QUEST_UNAVAILABLE" });

        now = startsAt;
        expect(await quests(app, buyer)).toMatchObject([
            { questId: "buyer", steps: [{ points: 0, reached: false }] },
        ]);
        expect((await claim(app, buyer)).json()).toMatchObject({ error: "STEP_NOT_REACHED" });

        expect((await submit(app, buyer, "always")).statusCode).toBe(200);
        expect(await quests(app, buyer)).toMatchObject([
            { questId: "buyer", steps: [{ points: 1, reached: true }] },
        ]);
        const claimed = await claim(app, buyer);
        expect(claimed.statusCode).toBe(200);
        expect(claimed.json()).toMatchObject({ resources: { gems: 5 } });
    });

    it("decides a claim by the time after the base's lock", async () => {
        const app = await startApp();
        const buyer = await player(app);
        now = justBefore;

        const [answer] = await behindBaseLock(
            database,
            buyer.id,
            () => [claim(app, buyer)],
            () => {
                now = startsAt;
            }
        );

        expect(answer.json()).toMatchObject({ error: "STEP_NOT_REACHED" });
    });
});

describe("served content", () => {
    it("gives apps availableFrom as the pack writes it, for a countdown", async () => {
        const app = await startApp();
        const { headers } = await createAccount(app, "reader");
        now = justBefore;

        const manifest = await app.inject({ url: "/content/manifest", headers });
        const keys = manifest.json<{ files: Record<string, string> }>().files;
        const served = async (path: string) =>
            (await app.inject({ url: `/content/files/${keys[path]}` })).json();

        expect(await served("products.json")).toContainEqual(
            expect.objectContaining({ id: "later", availableFrom: startsAt.toISOString() })
        );
        expect((await served("quests.json")).quests[0]).toMatchObject({
            availableFrom: "2026-01-01T13:00:00+01:00",
        });
    });
});
