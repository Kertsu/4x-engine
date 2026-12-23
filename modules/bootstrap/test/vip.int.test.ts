import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { connect } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { createPack, fixturePack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const vipOne = {
    points: 5,
    grants: { marches: 2 },
    modifiers: [{ stat: "atk", percent: 10 }],
    effects: [
        { type: "load", percent: 25 },
        { type: "hospitalCapacity", percent: 55 },
    ],
    dailyReward: { resources: { food: 5 }, items: { "vip-token": 1 } },
};
const productId = "vip.perks";
const maintenanceToken = "test-maintenance";
const fakeReceipts = new FakeReceiptProvider();
const files = {
    resources: [
        { id: "food", defaultStorage: 100, starting: 30 },
        { id: "gems", premium: true, starting: 30 },
    ],
    buildings: [
        { id: "hall", levels: [{ buildSeconds: 60 }] },
        {
            id: "ward",
            startingLevel: 1,
            levels: [{ buildSeconds: 0, hospital: { capacity: 10, woundedPercent: 50 } }],
        },
    ],
    items: [{ id: "vip-token", effect: { type: "vipPoints", amount: 8 } }],
    time: { dayStartsAtHourUtc: 4 },
    vip: {
        levels: [{ points: 0, dailyReward: { resources: { food: 2 } } }, vipOne, { points: 25 }],
        pointsPerPremiumSpent: { gems: 2 },
    },
    store: [
        { id: "starter", currency: "food", price: 1, reward: { items: { "vip-token": 1 } } },
        { id: "premium", currency: "gems", price: 4, reward: { resources: { food: 1 } } },
        {
            id: "vip-exclusive",
            currency: "food",
            price: 1,
            reward: { items: { "vip-token": 1 } },
            limit: 1,
            requires: { levels: [{ buildingId: "hall", level: 1 }], vipLevel: 1 },
        },
    ],
    products: [
        { id: productId, requires: { vipLevel: 1 }, limit: 2, reward: { resources: { gems: 5 } } },
        { id: "ordinary", reward: { resources: { food: 1 } } },
    ],
    quests: {
        quests: [
            {
                id: "reach-vip",
                reset: "none",
                steps: [
                    {
                        count: { on: "vip.levelUp", where: { level: { min: 1 } }, points: 1 },
                        target: 1,
                        reward: { resources: { food: 1 } },
                    },
                ],
            },
            {
                id: "claim-vip-one",
                reset: "none",
                steps: [
                    {
                        count: { on: "vip.dailyClaimed", where: { level: 1 }, points: 1 },
                        target: 2,
                        reward: { resources: { food: 1 } },
                    },
                ],
            },
        ],
    },
};
let now = new Date("2026-01-01T03:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let connection: ReturnType<typeof connect> | undefined;
let api: FastifyInstance;
let withoutVip: FastifyInstance;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    const config = { databaseUrl, authSecret: "test", clock: { now: () => now } };
    connection = connect(databaseUrl);
    const directory = await createPack(files);
    try {
        api = await createApp(
            { ...config, contentPackDir: directory, receiptsFake: true, maintenanceToken },
            fakeReceipts
        );
        // Another game, so in a database of its own.
        await connection.db.execute("create database without_vip");
        const otherUrl = new URL(databaseUrl);
        otherUrl.pathname = "without_vip";
        withoutVip = await createApp({
            ...config,
            databaseUrl: otherUrl.href,
            contentPackDir: fixturePack,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await api?.close();
    await withoutVip?.close();
    await connection?.close();
    await container?.stop();
});

async function signUp(app: FastifyInstance) {
    return (await createAccount(app)).headers;
}

async function found(app = api) {
    const headers = await signUp(app);
    const response = await app.inject({ method: "POST", url: "/bases", headers });
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    return { id, headers, root: `/bases/${id}` };
}

const emptyBonuses = { grants: {}, modifiers: [], effects: [] };

it("shows the current ladder to base owners, with neutral VIP status on packs without it", async () => {
    const { root, headers } = await found();
    const url = `${root}/vip`;
    const initial = await api.inject({ url, headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
        level: 0,
        points: 0,
        nextLevelPoints: 5,
        bonuses: emptyBonuses,
        dailyClaimed: false,
    });
    expect((await api.inject({ url })).statusCode).toBe(401);
    expect((await api.inject({ url, headers: await signUp(api) })).statusCode).toBe(404);
    expect((await api.inject({ url: `/bases/${randomUUID()}/vip`, headers })).statusCode).toBe(404);

    const disabled = await found(withoutVip);
    const inactive = await withoutVip.inject({
        url: `${disabled.root}/vip`,
        headers: disabled.headers,
    });
    expect(inactive.statusCode).toBe(200);
    expect(inactive.json()).toEqual({
        level: 0,
        points: 0,
        nextLevelPoints: null,
        bonuses: emptyBonuses,
        dailyClaimed: false,
    });
});

it("serializes item use and premium spend, retaining both awards and only one transition", async () => {
    const { id, root, headers } = await found();
    const purchase = (offerId: string) =>
        api.inject({ method: "POST", url: `${root}/store/${offerId}/purchase`, headers });
    expect((await purchase("starter")).statusCode).toBe(200);
    const responses = await behindBaseLock(connection!.db, id, () => [
        api.inject({ method: "POST", url: `${root}/items/vip-token/use`, headers }),
        purchase("premium"),
    ]);
    for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.json().marchLimit).toBe(3);
    }
    const vip = await api.inject({ url: `${root}/vip`, headers });
    expect(vip.statusCode).toBe(200);
    expect(vip.json()).toEqual({
        level: 1,
        points: 16,
        nextLevelPoints: 25,
        bonuses: { grants: vipOne.grants, modifiers: vipOne.modifiers, effects: vipOne.effects },
        dailyClaimed: false,
    });
    const inbox = await api.inject({ url: `${root}/reports`, headers });
    expect(
        inbox
            .json<{ reports: Array<{ type: string }> }>()
            .reports.filter(({ type }) => type === "vip.levelUp")
    ).toMatchObject([
        { at: now.toISOString(), payload: { previousLevel: 0, level: 1, points: 8 } },
    ]);
    const quests = await api.inject({ url: `${root}/quests`, headers });
    const statuses = quests.json<{ quests: Array<{ questId: string }> }>().quests;
    expect(statuses.find(({ questId }) => questId === "reach-vip")).toMatchObject({
        steps: [{ points: 1, reached: true }],
    });
});

it("shows the hospital's capacity with the VIP level's hospitalCapacity effect", async () => {
    const { root, headers } = await found();
    expect((await api.inject({ url: root, headers })).json().hospitalCapacity).toBe(10);
    const purchase = api.inject({ method: "POST", url: `${root}/store/starter/purchase`, headers });
    expect((await purchase).statusCode).toBe(200);

    // 10 × 1.55 is 15.5, rounded down.
    const used = await api.inject({ method: "POST", url: `${root}/items/vip-token/use`, headers });
    expect(used.statusCode).toBe(200);
    expect(used.json().hospitalCapacity).toBe(15);
    expect((await api.inject({ url: root, headers })).json().hospitalCapacity).toBe(15);
});

it("claims only the current level once per game day, without catch-up", async () => {
    const { id, root, headers } = await found();
    const url = `${root}/vip/daily`;
    const claim = () => api.inject({ method: "POST", url, headers });
    const status = async () => (await api.inject({ url: `${root}/vip`, headers })).json();
    try {
        const first = await claim();
        expect(first.statusCode).toBe(200);
        expect(first.json()).toMatchObject({ resources: { food: { amount: 32 } }, items: {} });
        const levelUp = await api.inject({
            method: "POST",
            url: `${root}/store/premium/purchase`,
            headers,
        });
        expect(levelUp.statusCode).toBe(200);
        now = new Date("2026-01-01T03:59:59.999Z");
        expect((await status()).dailyClaimed).toBe(true);
        const duplicate = await claim();
        expect(duplicate.statusCode).toBe(409);
        expect(duplicate.json().error).toBe("ALREADY_CLAIMED");

        const responses = await behindBaseLock(
            connection!.db,
            id,
            () => [claim(), claim()],
            () => {
                now = new Date("2026-01-01T04:00:00Z");
            }
        );
        expect(
            responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
        ).toEqual([200, 409]);
        expect(responses.find(({ statusCode }) => statusCode === 200)?.json()).toMatchObject({
            resources: { food: { amount: 38 } },
            items: { "vip-token": 1 },
        });
        expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
            "ALREADY_CLAIMED"
        );
        expect((await status()).dailyClaimed).toBe(true);

        now = new Date("2026-01-04T04:00:00Z");
        expect((await status()).dailyClaimed).toBe(false);
        const afterGap = await claim();
        expect(afterGap.statusCode).toBe(200);
        expect(afterGap.json()).toMatchObject({
            resources: { food: { amount: 43 } },
            items: { "vip-token": 2 },
        });

        const { reports } = (await api.inject({ url: `${root}/reports`, headers })).json<{
            reports: Array<{ type: string }>;
        }>();
        expect(reports.filter(({ type }) => type === "vip.dailyClaimed")).toMatchObject([
            {
                at: now.toISOString(),
                payload: {
                    level: 1,
                    reward: { resources: { food: 5 }, items: { "vip-token": 1 } },
                },
            },
            { at: "2026-01-01T04:00:00.000Z", payload: { level: 1 } },
            { at: "2026-01-01T03:00:00.000Z", payload: { level: 0 } },
        ]);
        const { quests } = (await api.inject({ url: `${root}/quests`, headers })).json<{
            quests: Array<{ questId: string }>;
        }>();
        expect(quests.find(({ questId }) => questId === "claim-vip-one")).toMatchObject({
            steps: [{ points: 2, reached: true }],
        });
    } finally {
        now = new Date("2026-01-01T03:00:00Z");
    }
});

it("requires ownership and a reward on the current level", async () => {
    const base = await found();
    const url = `${base.root}/vip/daily`;
    expect((await api.inject({ method: "POST", url })).statusCode).toBe(401);
    expect((await api.inject({ method: "POST", url, headers: await signUp(api) })).statusCode).toBe(
        404
    );

    for (let purchase = 0; purchase < 4; purchase += 1) {
        expect(
            (
                await api.inject({
                    method: "POST",
                    url: `${base.root}/store/premium/purchase`,
                    headers: base.headers,
                })
            ).statusCode
        ).toBe(200);
    }
    const disabled = await found(withoutVip);
    for (const [app, { root, headers }] of [
        [api, base],
        [withoutVip, disabled],
    ] as const) {
        const response = await app.inject({ method: "POST", url: `${root}/vip/daily`, headers });
        expect(response.statusCode).toBe(404);
        expect(response.json().error).toBe("NO_VIP_DAILY_REWARD");
        expect((await app.inject({ url: `${root}/vip`, headers })).json().dailyClaimed).toBe(false);
    }
});

it("unlocks the one-time VIP offer when its last prerequisite finishes", async () => {
    const { root, headers } = await found();
    const purchase = (offerId: string) =>
        api.inject({ method: "POST", url: `${root}/store/${offerId}/purchase`, headers });
    const exclusive = async () => {
        const result = await api.inject({ url: `${root}/store`, headers });
        expect(result.statusCode).toBe(200);
        return result
            .json<{ offers: Array<{ id: string }> }>()
            .offers.find(({ id }) => id === "vip-exclusive");
    };
    expect(await exclusive()).toMatchObject({ locked: true, available: false, remaining: 1 });
    const denied = await purchase("vip-exclusive");
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("OFFER_LOCKED");
    expect((await purchase("premium")).statusCode).toBe(200);
    expect(await exclusive()).toMatchObject({ locked: true });
    const build = await api.inject({
        method: "POST",
        url: `${root}/builds`,
        headers,
        payload: { buildingId: "hall" },
    });
    expect(build.statusCode).toBe(201);
    const previousNow = now;
    try {
        now = new Date("2026-01-01T03:01:00Z");
        expect(await exclusive()).toMatchObject({ locked: false, available: true });
        const bought = await purchase("vip-exclusive");
        expect(bought.statusCode).toBe(200);
        expect(bought.json()).toMatchObject({
            resources: { food: { amount: 30 } },
            items: { "vip-token": 1 },
        });
        const soldOut = await purchase("vip-exclusive");
        expect(soldOut.statusCode).toBe(409);
        expect(soldOut.json().error).toBe("PURCHASE_LIMIT_REACHED");
        expect(await exclusive()).toMatchObject({ locked: false, available: false, remaining: 0 });
    } finally {
        now = previousNow;
    }
});

it("lists advisory product gates without refusing paid receipts", async () => {
    const buyer = await found();
    const other = await found();
    const url = `${buyer.root}/products`;
    const products = async ({ root, headers } = buyer, app = api) => {
        const result = await app.inject({ url: `${root}/products`, headers });
        expect(result.statusCode).toBe(200);
        return result.json().products;
    };
    expect((await api.inject({ url })).statusCode).toBe(401);
    expect((await api.inject({ url, headers: other.headers })).statusCode).toBe(404);
    expect(await products(await found(withoutVip), withoutVip)).toEqual([]);
    expect(await products()).toMatchObject([
        { id: productId, locked: true, soldOut: false, limit: 2 },
        { id: "ordinary", locked: false, soldOut: false, limit: null },
    ]);

    const submit = (transactionId: string) =>
        api.inject({
            method: "POST",
            url: `${buyer.root}/receipts`,
            headers: buyer.headers,
            payload: { provider: "fake", receipt: { productId, transactionId } },
        });
    const first = await submit("vip-sale-1");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ status: "granted", amounts: { gems: 5 } });
    const replay = await submit("vip-sale-1");
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect((await products())[0]).toMatchObject({ locked: true, soldOut: false });
    expect((await submit("vip-sale-2")).statusCode).toBe(200);
    expect((await products())[0]).toMatchObject({ locked: true, soldOut: true });
    expect((await products(other))[0]).toMatchObject({ locked: true, soldOut: false });

    const excess = await submit("vip-sale-3");
    expect(excess.statusCode).toBe(200);
    expect(excess.json()).toMatchObject({ status: "granted", amounts: { gems: 5 } });
    expect((await api.inject({ url: buyer.root, headers: buyer.headers })).json()).toMatchObject({
        resources: { gems: { amount: 45 } },
    });

    fakeReceipts.void("vip-sale-1", now);
    fakeReceipts.void("vip-sale-2", now);
    const refunded = await api.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: `Bearer ${maintenanceToken}` },
    });
    expect(refunded.statusCode).toBe(200);
    expect(refunded.json().refundedReceipts).toBe(2);
    expect((await products())[0]).toMatchObject({ locked: true, soldOut: false });
    const upgrade = await api.inject({
        method: "POST",
        url: `${buyer.root}/store/premium/purchase`,
        headers: buyer.headers,
    });
    expect(upgrade.statusCode).toBe(200);
    expect((await products())[0]).toMatchObject({ locked: false, soldOut: false });
});
