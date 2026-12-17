import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { MS_PER_DAY, MS_PER_HOUR, type Prize } from "@4x-engine/core";
import { connect, PgUnitOfWork, schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const maintenanceToken = "test-maintenance";
const MARGIN_MS = MS_PER_HOUR;
const files = {
    resources: [
        { id: "food", defaultStorage: 100, starting: 30 },
        { id: "gems", premium: true, starting: 0 },
    ],
    buildings: [],
    items: [{ id: "token", effect: { type: "resources", amounts: { food: 1 } } }],
};

let now = new Date("2026-03-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let connection: ReturnType<typeof connect>;
let api: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    connection = connect(databaseUrl);
    const directory = await createPack(files);
    try {
        api = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: directory,
            clock: { now: () => now },
            maintenanceToken,
            pruneMarginMs: MARGIN_MS,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await api?.close();
    await connection?.close();
    await postgres?.stop();
});

type Player = { id: string; root: string; headers: { authorization: string } };

async function found(): Promise<Player> {
    const { headers } = await createAccount(api, "p");
    const base = await api.inject({ method: "POST", url: "/bases", headers });
    expect(base.statusCode).toBe(201);
    const { id } = base.json<{ id: string }>();

    return { id, root: `/bases/${id}`, headers };
}

/** Prizes as a freeze writes them, won now, each a millisecond after the one before. */
async function givePrizes(
    baseId: string,
    rewards: Array<Prize["reward"]>,
    { expiresAt = null }: { expiresAt?: Date | null } = {}
): Promise<Array<string>> {
    const prizes = rewards.map((reward, index) => ({
        id: randomUUID(),
        baseId,
        kind: "event.ranked" as const,
        sourceId: randomUUID(),
        details: { rank: index + 1 },
        reward,
        createdAt: new Date(now.getTime() + index),
        expiresAt,
        claimedAt: null,
    }));
    await connection.db.insert(schema.prizes).values(prizes);

    return prizes.map((prize) => prize.id);
}

/** Sets the base's saved resources, and its debt when given. */
async function setBase(
    baseId: string,
    { resources, debt }: { resources: Record<string, number>; debt?: Record<string, number> }
) {
    await connection.db.execute(`
        update bases set resources = '${JSON.stringify(resources)}'
            ${debt ? `, debt = '${JSON.stringify(debt)}'` : ""}
        where id = '${baseId}'
    `);
}

async function baseVersion(baseId: string): Promise<number> {
    const { rows } = await connection.db.execute<{ version: number }>(
        `select version from bases where id = '${baseId}'`
    );

    return rows[0].version;
}

function claim(player: Player, prizeId: string, key: string = randomUUID()) {
    return api.inject({
        method: "POST",
        url: `${player.root}/prizes/${prizeId}/claim`,
        headers: { ...player.headers, "idempotency-key": key },
    });
}

function claimAll(player: Player) {
    return api.inject({
        method: "POST",
        url: `${player.root}/prizes/claim`,
        headers: player.headers,
        payload: { all: true },
    });
}

function list(player: Player, after?: string) {
    return api.inject({
        url: `${player.root}/prizes${after ? `?after=${encodeURIComponent(after)}` : ""}`,
        headers: player.headers,
    });
}

async function view(player: Player) {
    const response = await api.inject({ url: player.root, headers: player.headers });
    expect(response.statusCode).toBe(200);

    return response.json<{
        resources: Record<string, { amount: number }>;
        debt: Record<string, number>;
        items: Record<string, number>;
        unclaimedPrizes: number;
    }>();
}

const prune = () =>
    api.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: `Bearer ${maintenanceToken}` },
    });

it("shows a full storage's overflow and loses nothing until the player claims", async () => {
    const player = await found();
    await setBase(player.id, { resources: { food: 90, gems: 0 }, debt: { food: 10 } });
    const [prizeId] = await givePrizes(player.id, [
        { resources: { food: 50, gems: 7 }, items: { token: 2 } },
    ]);
    const preview = {
        resources: { food: 10, gems: 7 },
        debtPaid: { food: 10 },
        items: { token: 2 },
        overflow: { food: 30 },
    };

    const listed = await list(player);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
        prizes: [
            {
                id: prizeId,
                kind: "event.ranked",
                sourceId: expect.any(String),
                details: { rank: 1 },
                reward: { resources: { food: 50, gems: 7 }, items: { token: 2 } },
                createdAt: now.toISOString(),
                expiresAt: null,
                preview,
            },
        ],
        next: null,
        unclaimed: 1,
    });
    // Storage room made before the claim is used by it: nothing was lost yet.
    await setBase(player.id, { resources: { food: 40, gems: 0 } });
    expect((await list(player)).json().prizes[0].preview.overflow).toEqual({});
    await setBase(player.id, { resources: { food: 90, gems: 0 } });
    expect((await view(player)).unclaimedPrizes).toBe(1);

    const claimed = await claim(player, prizeId);
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json()).toEqual({ ...preview, claimed: 1, unclaimed: 0 });
    expect(await view(player)).toMatchObject({
        resources: { food: { amount: 100 }, gems: { amount: 7 } },
        debt: {},
        items: { token: 2 },
        unclaimedPrizes: 0,
    });
    expect((await list(player)).json()).toEqual({ prizes: [], next: null, unclaimed: 0 });
});

it("pays a prize once, also when it is claimed twice at the same time", async () => {
    const player = await found();
    const [prizeId] = await givePrizes(player.id, [{ resources: { food: 5 }, items: {} }]);

    const responses = await behindBaseLock(connection.db, player.id, () => [
        claim(player, prizeId),
        claim(player, prizeId),
    ]);

    const statuses = responses.map((response) => response.statusCode);
    expect(statuses.toSorted((left, right) => left - right)).toEqual([200, 409]);
    expect(responses.find((response) => response.statusCode === 409)!.json().error).toBe(
        "PRIZE_ALREADY_CLAIMED"
    );
    expect((await view(player)).resources.food.amount).toBe(35);
    const again = await claim(player, prizeId);
    expect(again.statusCode).toBe(409);
    expect((await view(player)).resources.food.amount).toBe(35);
});

it("answers a repeated claim as the first time, without paying again", async () => {
    const player = await found();
    const [first, second] = await givePrizes(player.id, [
        { resources: { food: 5 }, items: {} },
        { resources: { food: 7 }, items: {} },
    ]);
    const key = randomUUID();

    const claimed = await claim(player, first, key);
    const repeated = await claim(player, first, key);

    expect(repeated.statusCode).toBe(200);
    expect(repeated.headers["idempotent-replayed"]).toBe("true");
    expect(repeated.json()).toEqual(claimed.json());
    expect((await claim(player, second, key)).json().error).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await view(player)).resources.food.amount).toBe(35);
});

it("hides another base's prize, an expired one and an unknown one", async () => {
    const player = await found();
    const other = await found();
    const [othersPrize] = await givePrizes(other.id, [{ resources: { food: 5 }, items: {} }]);
    const [expiring] = await givePrizes(player.id, [{ resources: { food: 5 }, items: {} }], {
        expiresAt: new Date(now.getTime() + MS_PER_DAY),
    });
    expect((await list(player)).json().prizes).toHaveLength(1);

    for (const prizeId of [othersPrize, randomUUID()]) {
        const response = await claim(player, prizeId);
        expect(response.statusCode).toBe(404);
        expect(response.json().error).toBe("UNKNOWN_PRIZE");
    }
    const strangers = await list({ ...other, headers: player.headers });
    expect(strangers.statusCode).toBe(404);

    // Expired while the claim waited for the base: it counts from when it runs.
    const [late] = await behindBaseLock(
        connection.db,
        player.id,
        () => [claim(player, expiring)],
        () => {
            now = new Date(now.getTime() + MS_PER_DAY);
        }
    );
    expect(late.statusCode).toBe(404);
    expect(late.json().error).toBe("UNKNOWN_PRIZE");
    expect((await list(player)).json()).toEqual({ prizes: [], next: null, unclaimed: 0 });
    expect((await view(player)).resources.food.amount).toBe(30);
    expect((await view(other)).unclaimedPrizes).toBe(1);
});

it("answers 404 for a prize that cleanup deletes at its expiry while the claim runs", async () => {
    const player = await found();
    const [prizeId] = await givePrizes(player.id, [{ resources: { food: 5 }, items: {} }]);

    // Cleanup has the expired prize in hand when the claim comes, and deletes it.
    const cleanup = await connection.db.$client.connect();
    await cleanup.query("begin");
    await cleanup.query(`select id from prizes where id = '${prizeId}' for update`);
    const claimed = claim(player, prizeId);
    await expectSessions(connection.db, "wait_event_type = 'Lock'", 1);
    await cleanup.query(`delete from prizes where id = '${prizeId}'`);
    await cleanup.query("commit");
    cleanup.release();

    const response = await claimed;
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe("UNKNOWN_PRIZE");
    expect((await view(player)).resources.food.amount).toBe(30);
});

it.each(["the claim", "cleanup"])(
    "pays a claim of all once, or answers it, when %s starts first and cleanup comes at the expiry",
    async (first) => {
        const player = await found();
        const expiresAt = new Date(now.getTime() + MS_PER_DAY);
        const [older, newer] = await givePrizes(
            player.id,
            [
                { resources: { food: 5 }, items: {} },
                { resources: { food: 7 }, items: {} },
            ],
            { expiresAt }
        );
        // The older one has the lower id: cleanup goes by id, a claim newest first.
        const [low, high] = [randomUUID(), randomUUID()].toSorted();
        await connection.db.execute(`
            update prizes set id = case id when '${older}' then '${low}'::uuid
                else '${high}'::uuid end
            where id in ('${older}', '${newer}')
        `);
        // The claim's server sees them a millisecond before they expire; cleanup's, after.
        now = new Date(expiresAt.getTime() - 1);
        // Maintenance's step for prizes, with no margin.
        const cleanup = () =>
            new PgUnitOfWork(connection.db).runLong(({ prizes }) =>
                prizes.prune(new Date(expiresAt.getTime() + 1), 1000)
            );
        const held = await connection.db.$client.connect();
        await held.query("begin");
        await held.query(`select id from prizes where id = '${low}' for update`);

        let claimed: ReturnType<typeof claimAll>;
        if (first === "the claim") {
            claimed = claimAll(player);
            await expectSessions(connection.db, "wait_event_type = 'Lock'", 1);
            // Cleanup takes nothing a claim holds, so it never waits for one.
            await cleanup();
        } else {
            await cleanup();
            claimed = claimAll(player);
            await expectSessions(connection.db, "wait_event_type = 'Lock'", 1);
        }
        await held.query("commit");
        held.release();

        const response = await claimed;
        expect(response.statusCode).toBe(200);
        // First, the claim pays both; after cleanup, only the one it couldn't delete.
        expect(response.json()).toMatchObject(
            first === "the claim"
                ? { claimed: 2, resources: { food: 12 } }
                : { claimed: 1, resources: { food: 5 } }
        );
        expect((await view(player)).resources.food.amount).toBe(first === "the claim" ? 42 : 35);
        await cleanup();
        expect(
            (await connection.db.execute(`select 1 from prizes where base_id = '${player.id}'`))
                .rows
        ).toEqual([]);
        now = expiresAt;
    }
);

it("lists prizes in pages, newest first", async () => {
    const player = await found();
    const ids = await givePrizes(
        player.id,
        Array.from({ length: 60 }, () => ({ resources: { food: 1 }, items: {} }))
    );

    const first = (await list(player)).json<{ prizes: Array<{ id: string }>; next: string }>();
    expect(first.prizes.map((prize) => prize.id)).toEqual(ids.toReversed().slice(0, 50));
    const second = (await list(player, first.next)).json();
    expect(second.prizes.map((prize: { id: string }) => prize.id)).toEqual(
        ids.toReversed().slice(50)
    );
    expect(second).toMatchObject({ next: null, unclaimed: 60 });
});

it("claims all prizes in one save, at most CLAIM_ALL_LIMIT at a time", async () => {
    const player = await found();
    await givePrizes(
        player.id,
        Array.from({ length: 250 }, () => ({ resources: { gems: 1 }, items: { token: 1 } }))
    );
    const version = await baseVersion(player.id);

    const all = await claimAll(player);

    expect(all.statusCode).toBe(200);
    expect(all.json()).toEqual({
        resources: { gems: 200 },
        debtPaid: {},
        items: { token: 200 },
        overflow: {},
        claimed: 200,
        unclaimed: 50,
    });
    expect(await baseVersion(player.id)).toBe(version + 1);
    expect((await claimAll(player)).json()).toMatchObject({ claimed: 50, unclaimed: 0 });
    expect((await claimAll(player)).json()).toMatchObject({ claimed: 0, unclaimed: 0 });
    expect(await view(player)).toMatchObject({
        resources: { gems: { amount: 250 } },
        items: { token: 250 },
    });
    const refused = await api.inject({
        method: "POST",
        url: `${player.root}/prizes/claim`,
        headers: player.headers,
        payload: {},
    });
    expect(refused.statusCode).toBe(400);
});

it("deletes claimed and expired prizes after the margin, never one that waits for good", async () => {
    const player = await found();
    const reward = { resources: { food: 1 }, items: {} };
    const [claimed, waiting] = await givePrizes(player.id, [reward, reward]);
    const [expiring] = await givePrizes(player.id, [reward], {
        expiresAt: new Date(now.getTime() + MS_PER_HOUR),
    });
    expect((await claim(player, claimed)).statusCode).toBe(200);
    const kept = async () =>
        (await connection.db.execute<{ id: string }>("select id from prizes")).rows
            .map(({ id }) => id)
            .filter((id) => [claimed, waiting, expiring].includes(id))
            .toSorted();

    const claimedAt = now.getTime();
    // Earlier tests' prizes may go too, so only these are counted.
    now = new Date(claimedAt + MARGIN_MS - 1);
    await prune();
    expect(await kept()).toEqual([claimed, waiting, expiring].toSorted());

    now = new Date(claimedAt + MS_PER_HOUR + MARGIN_MS + 1);
    const pruned = (await prune()).json();
    expect(pruned, JSON.stringify(pruned)).toHaveProperty("prizes");
    expect(pruned.prizes).toBeGreaterThanOrEqual(2);
    expect(await kept()).toEqual([waiting]);

    now = new Date(now.getTime() + 365 * MS_PER_DAY);
    await prune();
    expect(await kept()).toEqual([waiting]);
});
