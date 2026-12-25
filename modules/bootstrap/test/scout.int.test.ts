import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_FREEZE_DELAY_MS } from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    scoutArrival,
    startScout,
    type ContentPack,
} from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount, homeWorldOf } from "./accounts.js";
import { withoutJoins } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { eventFreezer } from "./event-freezer.js";
import { behindAllianceLock, behindBaseLock, expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pruneMarginMs = 5_000;
let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let app: FastifyInstance;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let pack: ContentPack;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await copyFixturePack();
    try {
        const basePath = join(directory, "base.json");
        const settings = JSON.parse(await readFile(basePath, "utf8"));
        await writeFile(
            basePath,
            JSON.stringify({ ...settings, scoutSpeed: 3600, scoutCost: { beta: 20 } })
        );
        const resourcePath = join(directory, "resources.json");
        const resources = JSON.parse(await readFile(resourcePath, "utf8"));
        await writeFile(
            resourcePath,
            JSON.stringify([...resources, { id: "gamma", starting: 50, premium: true }])
        );
        const rolePath = join(directory, "roles.json");
        const roles = JSON.parse(await readFile(rolePath, "utf8"));
        await writeFile(
            rolePath,
            JSON.stringify([
                ...roles,
                { id: "scout", grants: { scouts: 1, scoutDetail: 3 } },
                { id: "shielded", grants: { shield: 1 } },
                { id: "watcher", grants: { antiScout: 2 } },
            ])
        );
        const itemPath = join(directory, "items.json");
        const items = JSON.parse(await readFile(itemPath, "utf8"));
        const lens = { type: "perk", seconds: 3600, grants: { scoutDetail: 1 } };
        await writeFile(itemPath, JSON.stringify([...items, { id: "lens", effect: lens }]));
        await writeFile(
            join(directory, "quests.json"),
            JSON.stringify({
                quests: [
                    {
                        id: "visits",
                        reset: "none",
                        steps: [
                            {
                                count: { on: "base.scouted", points: 1 },
                                target: 10,
                                reward: { resources: { beta: 1 } },
                            },
                        ],
                    },
                ],
            })
        );
        const eventPath = join(directory, "events.json");
        const events = JSON.parse(await readFile(eventPath, "utf8"));
        await writeFile(
            eventPath,
            JSON.stringify([
                ...events,
                {
                    id: "scouting",
                    durationSeconds: 3600,
                    rules: [{ on: "base.scouted", points: 1 }],
                    tiers: [{ points: 1, reward: { resources: { beta: 5 } } }],
                    rankRewards: {
                        personal: [{ from: 1, to: 10, reward: { resources: { beta: 1 } } }],
                    },
                },
            ])
        );
        pack = loadContentPack(directory);
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => now },
            adminToken: "admin",
            maintenanceToken: "maintenance",
            pruneMarginMs,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await postgres?.stop();
});

async function player(role?: string) {
    const { headers } = await createAccount(app);
    const created = await app.inject({ method: "POST", url: "/bases", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    const owner = { id, headers, url: `/bases/${id}` };
    if (role) {
        expect((await post(owner, "/role", { roleId: role })).statusCode).toBe(200);
    }
    return owner;
}

type Player = Awaited<ReturnType<typeof player>>;

const read = (owner: Player, suffix: string) =>
    app.inject({ url: `${owner.url}${suffix}`, headers: owner.headers });

async function identity(owner: Player) {
    const { name, avatar, allianceTag } = (await read(owner, "/profile")).json();
    return { name, avatar, allianceTag };
}

const post = (owner: Player, suffix: string, payload?: object) =>
    app.inject({ method: "POST", url: `${owner.url}${suffix}`, headers: owner.headers, payload });

const send = (sender: Player, baseId: string) => post(sender, "/scouts", { baseId });

type Trip = {
    id: string;
    startedAt: string;
    arrivesAt: string;
    returnsAt: string;
    recalledAt: string | null;
    targetBaseId: string;
};

async function outgoing(owner: Player): Promise<Array<Trip>> {
    const response = await read(owner, "/scouts");
    expect(response.statusCode).toBe(200);
    return response.json<{ scouts: Array<Trip> }>().scouts;
}

async function createAlliance(leader: Player): Promise<string> {
    const response = await post(leader, "/alliance", { name: `scout-${leader.id}` });
    expect(response.statusCode).toBe(201);
    return response.json<{ id: string }>().id;
}

async function addToAlliance(leader: Player, member: Player, allianceId: string) {
    await post(member, "/alliance/request", { allianceId });
    expect((await post(leader, "/alliance/approve", { baseId: member.id })).statusCode).toBe(200);
}

async function openScoutingWindow() {
    const response = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        payload: { templateId: "scouting", startsAt: now.toISOString() },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ id: string; endsAt: string }>();
}

async function seedScout(sender: Player, target: Player) {
    return transactions.run(async ({ arrivals, bases, scouts }) => {
        await bases.lockByIds([sender.id, target.id]);
        const sending = (await bases.findById(sender.id))!;
        const defending = (await bases.findById(target.id))!;
        const { base, scout } = startScout(
            pack,
            sending,
            { id: randomUUID(), target: defending, allied: false, scouts: [] },
            now
        );
        await bases.update(base);
        await scouts.insert(scout);
        await arrivals.add(scoutArrival(scout));
        return scout;
    });
}

it.each(["target", "sender"])(
    "saves one result for both sides when the %s settles first",
    async (first) => {
        const sender = await player("scout");
        const target = await player();
        const scout = await seedScout(sender, target);
        now = addMilliseconds(scout.arrivesAt, -1);
        expect((await read(target, "/reports")).json().reports).toEqual([]);

        now = scout.arrivesAt;
        if (first === "sender") {
            expect((await read(sender, "/reports")).statusCode).toBe(200);
        }
        const targetInbox = await read(target, "/reports");
        expect(targetInbox.json().reports).toEqual([
            {
                id: scout.id,
                type: "base.scouted",
                at: scout.arrivesAt.toISOString(),
                read: false,
                payload: {
                    scoutId: scout.id,
                    senderBaseId: sender.id,
                    profiles: { [sender.id]: await identity(sender) },
                },
            },
        ]);
        now = addSeconds(now, 1);
        await transactions.run(async ({ bases }) => {
            const saved = (await bases.findByIdForUpdate(target.id))!;
            await bases.update({ ...saved, resources: { ...saved.resources, beta: 35 } });
        });
        const senderInbox = await read(sender, "/reports");
        expect(senderInbox.json().reports).toEqual([
            expect.objectContaining({
                id: scout.id,
                type: "scout.report",
                at: scout.arrivesAt.toISOString(),
                payload: expect.objectContaining({
                    scoutId: scout.id,
                    targetBaseId: target.id,
                    resources: { alpha: expect.any(Number), beta: 200 },
                    level: 3,
                    buildings: {
                        "alpha-producer": [1],
                        storehouse: [0],
                        processor: [0],
                        hospital: [0],
                    },
                }),
            }),
        ]);
        expect((await read(sender, "/reports")).json()).toEqual(senderInbox.json());
        expect((await read(target, "/reports")).json()).toEqual(targetInbox.json());
        const savedSender = await transactions.run(({ bases }) => bases.findById(sender.id));
        expect(savedSender?.questProgress).toMatchObject([{ questId: "visits", points: { 0: 1 } }]);
    }
);

it("waits for a target write before capturing its arrival state", async () => {
    const sender = await player("scout");
    const target = await player();
    const scout = await seedScout(sender, target);

    now = scout.arrivesAt;

    const [inbox] = await behindBaseLock(
        database.db,
        target.id,
        () => [read(sender, "/reports")],
        async (bases) => {
            const stored = (await bases.findById(target.id))!;
            await bases.update({ ...stored, resources: { ...stored.resources, beta: 35 } });
        }
    );
    expect(inbox.json().reports).toMatchObject([
        { id: scout.id, payload: { resources: { beta: 35 } } },
    ]);
});

it("lands a scout that was sent while a read of its target waited", async () => {
    const sender = await player("scout");
    const target = await player();
    let inbox: ReturnType<typeof read> | undefined;
    let scoutId: string | undefined;
    try {
        await transactions.run(async ({ arrivals, bases, scouts }) => {
            await bases.lockByIds([sender.id, target.id]);
            inbox = read(target, "/reports");
            await expectRowLockWaiters(database.db, "bases", 1);

            const sending = (await bases.findById(sender.id))!;
            const defending = (await bases.findById(target.id))!;
            const { base, scout } = startScout(
                pack,
                sending,
                { id: randomUUID(), target: defending, allied: false, scouts: [] },
                now
            );
            await scouts.insert(scout);
            await arrivals.add(scoutArrival(scout));
            await bases.update(base);
            scoutId = scout.id;
            now = scout.arrivesAt;
        });
    } finally {
        await inbox;
    }
    expect((await inbox)?.json().reports).toMatchObject([{ id: scoutId, type: "base.scouted" }]);
});

it("dispatches, lists only outgoing scouts, and recalls with no refund or reports", async () => {
    const sender = await player("scout");
    const target = await player();
    const sent = await send(sender, target.id);
    expect(sent.statusCode).toBe(201);
    expect(sent.json()).toMatchObject({
        id: sender.id,
        resources: { beta: { amount: 180 } },
        marches: [],
    });
    const [scout] = await outgoing(sender);
    expect(scout).toEqual({
        id: expect.any(String),
        targetBaseId: target.id,
        startedAt: now.toISOString(),
        arrivesAt: expect.any(String),
        returnsAt: expect.any(String),
        recalledAt: null,
    });
    expect(await outgoing(target)).toEqual([]);

    now = addMilliseconds(now, 250);
    const recallUrl = `/scouts/${scout.id}/recall`;
    expect((await post(target, recallUrl)).json().error).toBe("NOT_FOUND");
    expect((await post(sender, recallUrl)).json()).toMatchObject({
        id: sender.id,
        resources: { beta: { amount: 180 } },
    });
    expect((await post(sender, recallUrl)).json().error).toBe("SCOUT_NOT_RECALLABLE");
    expect((await send(sender, target.id)).json().error).toBe("SCOUT_LIMIT_REACHED");
    const returnsAt = addMilliseconds(now, 250);
    expect(await outgoing(sender)).toEqual([
        { ...scout, recalledAt: now.toISOString(), returnsAt: returnsAt.toISOString() },
    ]);
    now = returnsAt;
    expect(await outgoing(sender)).toEqual([]);
    now = new Date(scout.arrivesAt);
    expect((await read(sender, "/reports")).json().reports).toEqual([]);
    expect((await read(target, "/reports")).json().reports).toEqual([]);
});

it("keeps the slot until return and evaluates counter-intel at arrival", async () => {
    const sender = await player("scout");
    const target = await player();
    expect((await send(sender, target.id)).statusCode).toBe(201);
    const [scout] = await outgoing(sender);
    now = addMilliseconds(now, 1);
    expect((await post(target, "/role", { roleId: "watcher" })).statusCode).toBe(200);
    now = new Date(scout.arrivesAt);
    expect((await read(sender, "/reports")).json().reports).toMatchObject([
        { id: scout.id, type: "scout.report", payload: { level: 1 } },
    ]);
    expect((await post(sender, `/scouts/${scout.id}/recall`)).json().error).toBe(
        "SCOUT_NOT_RECALLABLE"
    );
    expect((await send(sender, target.id)).json().error).toBe("SCOUT_LIMIT_REACHED");
    expect(await outgoing(sender)).toEqual([scout]);
    now = new Date(scout.returnsAt);
    expect(await outgoing(sender)).toEqual([]);
    expect((await send(sender, target.id)).statusCode).toBe(201);
});

it("evaluates its sender's detail at arrival, with a perk used on the way", async () => {
    const sender = await player("scout");
    const target = await player("watcher");
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(sender.id))!;
        await bases.update({ ...base, items: { lens: 1 } });
    });
    const scout = await seedScout(sender, target);
    now = addMilliseconds(now, 1);
    expect((await post(sender, "/items/lens/use")).statusCode).toBe(200);

    now = scout.arrivesAt;

    expect((await read(sender, "/reports")).json().reports).toMatchObject([
        { type: "scout.report", payload: { level: 2 } },
    ]);
});

it.each(["allied", "shielded"])("blocks at landing when the target becomes %s", async (reason) => {
    const sender = await player("scout");
    const target = await player();
    expect((await send(sender, target.id)).statusCode).toBe(201);
    const [scout] = await outgoing(sender);
    now = addMilliseconds(now, 1);
    if (reason === "allied") {
        await addToAlliance(sender, target, await createAlliance(sender));
    } else {
        expect((await post(target, "/role", { roleId: "shielded" })).statusCode).toBe(200);
    }
    now = new Date(scout.arrivesAt);
    expect(withoutJoins((await read(target, "/reports")).json().reports)).toMatchObject([
        { id: scout.id, type: "base.scouted", payload: { senderBaseId: sender.id } },
    ]);
    expect(withoutJoins((await read(sender, "/reports")).json().reports)).toEqual([
        {
            id: scout.id,
            type: "scout.blocked",
            at: scout.arrivesAt,
            read: false,
            payload: {
                scoutId: scout.id,
                targetBaseId: target.id,
                reason,
                profiles: { [target.id]: await identity(target) },
            },
        },
    ]);
    const stored = await transactions.run(({ bases }) => bases.findById(sender.id));
    expect(stored?.questProgress).toEqual([]);
    now = new Date(scout.returnsAt);
    const rejected = await send(sender, target.id);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toBe(reason === "allied" ? "ALLIED_TARGET" : "TARGET_SHIELDED");
});

it("rejects disabled scouting, unknown targets and foreign bases", async () => {
    const sender = await player("scout");
    const target = await player();
    const disabled = await send(target, sender.id);
    expect(disabled.statusCode).toBe(403);
    expect(disabled.json().error).toBe("SCOUTING_NOT_ALLOWED");
    for (const targetId of [sender.id, randomUUID()]) {
        const rejected = await send(sender, targetId);
        expect(rejected.statusCode).toBe(400);
        expect(rejected.json().error).toBe("UNKNOWN_BASE");
    }
    expect((await read({ ...sender, headers: target.headers }, "/scouts")).statusCode).toBe(404);
    expect((await send({ ...sender, headers: target.headers }, target.id)).statusCode).toBe(404);
});

it("takes the alliance lock before two dispatches compete for the last slot", async () => {
    const sender = await player("scout");
    const first = await player();
    const second = await player();
    const allianceId = await createAlliance(sender);

    const responses = await behindAllianceLock(database.db, allianceId, () => [
        send(sender, first.id),
        send(sender, second.id),
    ]);
    expect(
        responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([201, 409]);
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "SCOUT_LIMIT_REACHED"
    );
    expect(await outgoing(sender)).toHaveLength(1);
    expect((await read(sender, "")).json().resources.beta.amount).toBe(180);
});

it("ranks a scout that nobody has landed yet, and keeps its row until then", async () => {
    const sender = await player("scout");
    const target = await player();
    const window = await openScoutingWindow();
    expect((await send(sender, target.id)).statusCode).toBe(201);
    const [scout] = await outgoing(sender);
    expect(Date.parse(scout.returnsAt)).toBeLessThan(Date.parse(window.endsAt));
    now = addMilliseconds(new Date(window.endsAt), DEFAULT_FREEZE_DELAY_MS);
    // Home longer ago than the margin, but its landing still needs it.
    const kept = await transactions.runAlone(async ({ scouts }) => {
        await scouts.prune(addMilliseconds(now, -pruneMarginMs));
        return scouts.findById(scout.id);
    });
    expect(kept).not.toBeNull();

    const frozen = await eventFreezer(pack, { now: () => now }, transactions).freezeDue();
    expect(frozen).toMatchObject({ frozenWindows: 1 });
    const board = await app.inject({
        url: `/events/${window.id}/leaderboard?worldId=${await homeWorldOf(app, sender)}`,
        headers: sender.headers,
    });
    expect(board.json()).toMatchObject({
        final: true,
        entries: expect.arrayContaining([expect.objectContaining({ id: sender.id, points: 1 })]),
    });

    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.statusCode).toBe(200);
    expect(pruned.json().scouts).toBeGreaterThanOrEqual(1);
    expect(await transactions.run(({ scouts }) => scouts.findById(scout.id))).toBeNull();
    expect((await read(target, "/reports")).json().reports).toMatchObject([
        { id: scout.id, type: "base.scouted" },
    ]);
});

it("includes event rewards from an earlier unsaved scout in later intel", async () => {
    const earner = await player("scout");
    const firstTarget = await player();
    const observer = await player("scout");
    const window = await openScoutingWindow();
    expect((await send(earner, firstTarget.id)).statusCode).toBe(201);
    const [first] = await outgoing(earner);
    expect(Date.parse(first.arrivesAt)).toBeLessThan(Date.parse(window.endsAt));

    now = new Date(window.endsAt);
    expect((await send(observer, earner.id)).statusCode).toBe(201);
    const [second] = await outgoing(observer);
    now = new Date(second.arrivesAt);
    expect((await read(observer, "/reports")).json().reports).toMatchObject([
        { id: second.id, type: "scout.report", payload: { resources: { beta: 185 } } },
    ]);
});
