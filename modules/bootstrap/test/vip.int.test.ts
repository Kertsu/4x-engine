import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { behindColonyLock } from "./postgres-locks.js";

const fixture = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const vipOne = {
    points: 5,
    grants: { marches: 2 },
    modifiers: [{ stat: "atk", percent: 10 }],
    effects: [{ type: "load", percent: 25 }],
};
const files = {
    resources: [
        { id: "food", baseStorage: 100, starting: 30 },
        { id: "gems", premium: true, starting: 30 },
    ],
    buildings: [],
    items: [{ id: "vip-token", effect: { type: "vipPoints", amount: 8 } }],
    vip: {
        dayResetHourUtc: 4,
        levels: [{ points: 0 }, vipOne, { points: 25 }],
        pointsPerPremiumSpent: { gems: 2 },
    },
    store: [
        { id: "starter", currency: "food", price: 1, reward: { items: { "vip-token": 1 } } },
        { id: "premium", currency: "gems", price: 4, reward: { resources: { food: 1 } } },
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
    const directory = await mkdtemp(join(tmpdir(), "4x-vip-"));
    try {
        await Promise.all(
            Object.entries(files).map(([name, value]) =>
                writeFile(join(directory, `${name}.json`), JSON.stringify(value))
            )
        );
        api = await createApp({ ...config, contentPackDir: directory });
        withoutVip = await createApp({ ...config, contentPackDir: fixture });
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
    const response = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    expect(response.statusCode).toBe(201);
    return { authorization: `Bearer ${response.json().token}` };
}

async function found(app = api) {
    const headers = await signUp(app);
    const response = await app.inject({ method: "POST", url: "/colonies", headers });
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    return { id, headers, root: `/colonies/${id}` };
}

const emptyBonuses = { grants: {}, modifiers: [], effects: [] };

it("shows the current ladder to colony owners, with neutral VIP status on packs without it", async () => {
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
    expect((await api.inject({ url: `/colonies/${randomUUID()}/vip`, headers })).statusCode).toBe(
        404
    );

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
    const responses = await behindColonyLock(connection!.db, id, () => [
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
            .json<{ reports: { type: string }[] }>()
            .reports.filter(({ type }) => type === "vip.levelUp")
    ).toMatchObject([
        { at: now.toISOString(), payload: { previousLevel: 0, level: 1, points: 8 } },
    ]);
    const quests = await api.inject({ url: `${root}/quests`, headers });
    expect(quests.json().quests).toMatchObject([
        { questId: "reach-vip", steps: [{ points: 1, reached: true }] },
    ]);
});

it("reads the persisted claim against the shared UTC game-day boundary", async () => {
    const { id, root, headers } = await found();
    const transactions = new PgUnitOfWork(connection!.db);
    await transactions.run(async ({ colonies }) => {
        await colonies.lockByIds([id]);
        const colony = (await colonies.findById(id))!;
        await colonies.update({ ...colony, vipDailyClaimedAt: now });
    });
    const status = async () => (await api.inject({ url: `${root}/vip`, headers })).json();
    try {
        now = new Date("2026-01-01T03:59:59.999Z");
        expect((await status()).dailyClaimed).toBe(true);
        now = new Date("2026-01-01T04:00:00Z");
        expect((await status()).dailyClaimed).toBe(false);
    } finally {
        now = new Date("2026-01-01T03:00:00Z");
    }
});
