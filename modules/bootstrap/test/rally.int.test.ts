import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    joinRally,
    launchArrival,
    startBaseRally,
    startSpawnRally,
    type ContentPack,
} from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { withoutJoins } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { behindAllianceLock, behindBaseLock, expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const waitSeconds = 300;
let timestamp = Date.parse("2026-01-01T00:00:00Z");
const clock = { now: () => new Date(timestamp) };
const advance = (seconds: number) => {
    timestamp += seconds * 1000;
};
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let app: FastifyInstance;
let pack: ContentPack;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    postgres = await startPostgres();
    const directory = await copyFixturePack();
    try {
        const basePath = join(directory, "base.json");
        const settings = JSON.parse(await readFile(basePath, "utf8"));
        await writeFile(
            basePath,
            JSON.stringify({
                ...settings,
                rallyWaitSeconds: [waitSeconds],
                allianceCooldownSeconds: undefined,
                grants: { marches: 1, rallySize: 6 },
            })
        );
        // Room for the bases of all tests, all of them as near each other as before.
        const mapPath = join(directory, "map.json");
        const map = JSON.parse(await readFile(mapPath, "utf8"));
        await writeFile(
            mapPath,
            JSON.stringify({ ...map, width: 40, height: 40, secondsPerTile: 5 })
        );
        const encountersPath = join(directory, "encounters.json");
        const encounters = JSON.parse(await readFile(encountersPath, "utf8"));
        Object.assign(encounters[0].levels[1], {
            rallyOnly: true,
            rallyReward: { resources: { alpha: 7 }, items: { "crate-alpha": 2 } },
        });
        await writeFile(encountersPath, JSON.stringify(encounters));
        const buildingsPath = join(directory, "buildings.json");
        const buildings = JSON.parse(await readFile(buildingsPath, "utf8"));
        buildings.push({
            id: "armory",
            levels: [
                {
                    buildSeconds: 60,
                    modifiers: [
                        { stat: "atk", percent: 600, when: "attacking" },
                        { stat: "hp", percent: 400, when: "always" },
                    ],
                },
                { buildSeconds: 60 },
            ],
        });
        await writeFile(buildingsPath, JSON.stringify(buildings));
        pack = loadContentPack(directory);
        const databaseUrl = await postgres.createDatabase();
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock,
            maintenanceToken: "maintenance",
        });
        database = connect(databaseUrl);
        transactions = new PgUnitOfWork(database.db);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await postgres?.stop();
});

async function player() {
    const { accountId, headers } = await createAccount(app);
    const base = (await app.inject({ method: "POST", url: "/bases", headers })).json<{
        id: string;
    }>();
    await transactions.run(async ({ bases }) => {
        const stored = (await bases.findByIdForUpdate(base.id))!;
        await bases.update({ ...stored, units: { "unit-a": 10 } });
    });
    return { id: base.id, accountId, headers, url: `/bases/${base.id}` };
}

type Player = Awaited<ReturnType<typeof player>>;

async function allies(leader: Player, joiner: Player) {
    const created = await app.inject({
        method: "POST",
        url: `${leader.url}/alliance`,
        headers: leader.headers,
        payload: { name: `rally allies-${leader.id}` },
    });
    expect(created.statusCode).toBe(201);
    const allianceId: string = created.json().id;
    await app.inject({
        method: "POST",
        url: `${joiner.url}/alliance/request`,
        headers: joiner.headers,
        payload: { allianceId },
    });
    const approved = await app.inject({
        method: "POST",
        url: `${leader.url}/alliance/approve`,
        headers: leader.headers,
        payload: { baseId: joiner.id },
    });
    expect(approved.statusCode).toBe(200);
    return allianceId;
}

const send = (owner: Player, spawnId: string) =>
    app.inject({
        method: "POST",
        url: `${owner.url}/marches`,
        headers: owner.headers,
        payload: { spawnId, army: { "unit-a": 3 } },
    });
const reports = async (owner: Player) =>
    withoutJoins(
        (
            await app.inject({ method: "GET", url: `${owner.url}/reports`, headers: owner.headers })
        ).json().reports
    );
const identity = async (owner: Player) => {
    const response = await app.inject({ url: `${owner.url}/profile`, headers: owner.headers });
    const { name, avatar, allianceTag } = response.json();
    return { name, avatar, allianceTag };
};
const mapSpawn = async (owner: Player, spawnId: string) => {
    const { mapWorldId } = (await app.inject({ url: owner.url, headers: owner.headers })).json();
    return (
        await app.inject({
            method: "GET",
            url: `/map?worldId=${mapWorldId}`,
            headers: owner.headers,
        })
    )
        .json()
        .spawns.find(({ id }: { id: string }) => id === spawnId);
};
const prune = () =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

it("persists and prunes rallies without changing lazy spawn replay", async () => {
    const leader = await player();
    const joiner = await player();
    const allianceId = await allies(leader, joiner);
    const rallyId = randomUUID();
    const joinId = randomUUID();
    const spawnId = "spawn-1";
    const army = { "unit-a": 3 };
    const rally = await transactions.run(async ({ arrivals, bases, rallies, spawns }) => {
        const leaderBase = (await bases.findByIdForUpdate(leader.id))!;
        const started = startSpawnRally(
            pack,
            leaderBase,
            { id: rallyId, launchId: randomUUID(), spawnId, waitSeconds },
            army,
            allianceId,
            clock.now()
        );
        await rallies.insert(started.rally);
        await spawns.addArrival(started.arrival);
        await arrivals.add(launchArrival(started.rally));
        await bases.update(started.base);
        return started.rally;
    });
    await transactions.run(async ({ arrivals, bases, rallies, spawns }) => {
        const point = { worldId: rally.worldId, spawnId };
        expect(await spawns.arrivals(rally.arrivesAt, [point])).toEqual([
            { ...point, marchId: rallyId, rallyId, arrivesAt: rally.arrivesAt },
        ]);
        const [stored] = await rallies.findByIds([rallyId]);
        const joinerBase = (await bases.findByIdForUpdate(joiner.id))!;
        const joined = joinRally(pack, joinerBase, stored, joinId, army, allianceId, clock.now());
        await rallies.addJoin(rallyId, joined.join);
        expect(await arrivals.addBase(rally.launchId, joiner.id)).toBe(true);
        await bases.update(joined.base);
    });

    timestamp = rally.arrivesAt.getTime();
    // Reading a base in the rally launches it, which the map alone doesn't wait for.
    expect(await reports(joiner)).toEqual([]);
    expect(await mapSpawn(joiner, spawnId)).toMatchObject({ up: false });
    const rival = await player();
    advance(600);
    expect((await send(rival, spawnId)).statusCode).toBe(201);
    advance(25 * 3600);
    expect((await prune()).statusCode).toBe(200);
    expect(await reports(joiner)).toEqual([
        expect.objectContaining({
            id: joinId,
            type: "march.fought",
            payload: expect.objectContaining({
                rallyId,
                result: expect.objectContaining({ winner: "attacker" }),
            }),
        }),
    ]);
    await transactions.run(async ({ rallies, spawns }) => {
        expect(await rallies.findByIds([rallyId])).toEqual([]);
        expect(
            await spawns.arrivals(clock.now(), [{ worldId: rally.worldId, spawnId }])
        ).toHaveLength(1);
    });
});

const requestRally = (owner: Player, path = "", payload?: object) =>
    app.inject({
        method: path || payload ? "POST" : "GET",
        url: `${owner.url}/rallies${path}`,
        headers: owner.headers,
        payload,
    });

/** Settles the base and saves it, whether that files a report or not. */
const saveBase = (owner: Player) =>
    app.inject({
        method: "PUT",
        url: `${owner.url}/formations/0`,
        headers: owner.headers,
        payload: { army: {}, defends: false },
    });

const getBase = async (owner: Player) =>
    (await app.inject({ method: "GET", url: owner.url, headers: owner.headers })).json();

it("shows one private base rally roster and keeps the rally until pruning", async () => {
    const leader = await player();
    const joiner = await player();
    const defender = await player();
    const army = { "unit-a": 2 };
    const payload = { baseId: defender.id, army, waitSeconds };

    expect((await requestRally(leader, "", payload)).json().error).toBe("NOT_IN_ALLIANCE");
    await allies(leader, joiner);
    expect((await requestRally(leader, "", { ...payload, baseId: joiner.id })).json().error).toBe(
        "ALLIED_TARGET"
    );
    expect((await requestRally(leader, "", { ...payload, spawnId: "spawn-1" })).statusCode).toBe(
        400
    );
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(defender.id))!;
        await bases.update({ ...base, resources: { alpha: 1000, beta: 0 } });
    });

    const started = await requestRally(leader, "", payload);
    expect(started.statusCode).toBe(201);
    const [march] = started.json().marches;
    const { rallyId, arrivesAt, launchAt } = march;
    const status = { rallyId, arrivesAt, launchAt, leaderBaseId: leader.id };
    expect(march).toMatchObject({ targetBaseId: defender.id, spawnId: null, phase: "gathering" });
    expect((await getBase(defender)).incoming).toEqual([
        { ...status, phase: "gathering", participantBaseIds: [leader.id] },
    ]);

    advance(1);
    const joined = await requestRally(joiner, `/${rallyId}/join`, { army: { "unit-a": 1 } });
    expect(joined.statusCode).toBe(201);
    const gathering = {
        ...status,
        phase: "gathering",
        participantBaseIds: [leader.id, joiner.id],
    };
    expect((await getBase(defender)).incoming).toEqual([gathering]);
    expect((await requestRally(leader)).json()).toEqual({
        rallies: [{ ...gathering, targetBaseId: defender.id }],
    });

    timestamp = Date.parse(launchAt);
    expect((await getBase(defender)).incoming).toEqual([{ ...gathering, phase: "marching" }]);
    advance(1);
    expect(
        (
            await app.inject({
                method: "POST",
                url: `${joiner.url}/alliance/leave`,
                headers: joiner.headers,
            })
        ).statusCode
    ).toBe(200);
    expect((await getBase(defender)).incoming).toEqual([{ ...gathering, phase: "marching" }]);

    timestamp = Date.parse(arrivesAt);
    // Its landing is on the list, so nothing takes it away yet.
    const pruneNow = () =>
        transactions.runAlone(({ rallies }) => rallies.pruneOnBases(new Date(timestamp + 1)));
    expect(await pruneNow()).toBe(0);
    expect((await getBase(joiner)).marches[0].result).toMatchObject({
        outcome: "fought",
        loot: { alpha: 100 },
    });
    expect((await getBase(defender)).incoming).toEqual([]);
    const participants = {
        [leader.id]: await identity(leader),
        [joiner.id]: await identity(joiner),
    };
    expect(await reports(defender)).toMatchObject([
        {
            type: "base.attacked",
            payload: {
                rallyId,
                participantBaseIds: [leader.id, joiner.id],
                lost: { alpha: 300 },
                profiles: participants,
            },
        },
    ]);

    advance(25 * 3600);
    expect((await prune()).json().baseAttacks).toBe(1);
    const profiles = { ...participants, [defender.id]: await identity(defender) };
    expect(await reports(joiner)).toMatchObject([
        { type: "march.fought", payload: { rallyId, reward: { alpha: 100 }, profiles } },
    ]);
    expect(await reports(leader)).toMatchObject([
        { type: "march.fought", payload: { rallyId, reward: { alpha: 200 }, profiles } },
    ]);
    await transactions.run(async ({ rallies }) => {
        expect(await rallies.findByIds([rallyId])).toEqual([]);
    });
    expect(await reports(defender)).toHaveLength(1);
    expect(await reports(joiner)).toHaveLength(1);
});

it("hides a cancelled base rally without landing it or filing a defender report", async () => {
    const leader = await player();
    const joiner = await player();
    const defender = await player();
    await allies(leader, joiner);
    const army = { "unit-a": 2 };
    const started = await requestRally(leader, "", { baseId: defender.id, army, waitSeconds });
    expect(started.statusCode).toBe(201);
    const [{ rallyId, arrivesAt }] = started.json().marches;
    advance(1);
    expect((await requestRally(joiner, `/${rallyId}/join`, { army })).statusCode).toBe(201);
    advance(1);
    expect((await requestRally(leader, `/${rallyId}/recall`)).statusCode).toBe(200);
    expect((await getBase(defender)).incoming).toEqual([]);

    timestamp = Date.parse(arrivesAt) + 25 * 3600 * 1000;
    // The joiner hasn't saved its way home yet, which it works out from the rally.
    expect(await transactions.runAlone(({ rallies }) => rallies.pruneOnBases(clock.now()))).toBe(0);
    expect(await reports(defender)).toEqual([]);
    expect(await reports(joiner)).toMatchObject([{ type: "march.recalled", payload: { rallyId } }]);
    expect((await prune()).json().baseAttacks).toBe(1);
});

it("locks the defender for rally start and join, and the joiner for leader recall", async () => {
    const [defender, leader, joiner] = [await player(), await player(), await player()].toSorted(
        (left, right) => left.id.localeCompare(right.id)
    );
    await allies(leader, joiner);
    const army = { "unit-a": 2 };

    const [started] = await behindBaseLock(database.db, defender.id, () => [
        requestRally(leader, "", { baseId: defender.id, army, waitSeconds }),
    ]);
    expect(started.statusCode).toBe(201);
    const [{ rallyId }] = started.json().marches;
    advance(1);
    const [joined] = await behindBaseLock(database.db, defender.id, () => [
        requestRally(joiner, `/${rallyId}/join`, { army }),
    ]);
    expect(joined.statusCode).toBe(201);
    advance(1);
    const [recalled] = await behindBaseLock(database.db, joiner.id, () => [
        requestRally(leader, `/${rallyId}/recall`),
    ]);
    expect(recalled.statusCode).toBe(200);
    expect((await getBase(defender)).incoming).toEqual([]);
});

it("starts, shares and recalls spawn rallies through the base API", async () => {
    const leader = await player();
    const joiner = await player();
    const rival = await player();
    const spawnId = "spawn-2";
    const army = { "unit-a": 3 };
    const payload = { spawnId, army, waitSeconds };
    expect((await requestRally(leader, "", payload)).json().error).toBe("NOT_IN_ALLIANCE");
    const allianceId = await allies(leader, joiner);
    expect((await send(leader, spawnId)).json().error).toBe("RALLY_REQUIRED");

    const started = await requestRally(leader, "", payload);
    expect(started.statusCode).toBe(201);
    const [march] = started.json().marches;
    const { rallyId, launchAt, arrivesAt } = march;
    expect(march.phase).toBe("gathering");
    expect((await requestRally(rival)).json()).toEqual({ rallies: [] });
    expect((await requestRally(rival, `/${rallyId}/join`, { army })).json().error).toBe(
        "NOT_ALLIED"
    );
    expect(await mapSpawn(leader, spawnId)).toMatchObject({ rallyOnly: true, up: true });

    await app.inject({
        method: "POST",
        url: `${rival.url}/alliance/request`,
        headers: rival.headers,
        payload: { allianceId },
    });
    expect(
        (
            await app.inject({
                method: "POST",
                url: `${leader.url}/alliance/approve`,
                headers: leader.headers,
                payload: { baseId: rival.id },
            })
        ).statusCode
    ).toBe(200);
    advance(1);
    const candidates = [joiner, rival];
    const joins = await behindAllianceLock(database.db, allianceId, () =>
        candidates.map((candidate) => requestRally(candidate, `/${rallyId}/join`, { army }))
    );
    expect(
        joins.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([201, 409]);
    const accepted = joins.findIndex(({ statusCode }) => statusCode === 201);
    const first = candidates[accepted];
    const remaining = candidates[1 - accepted];
    expect(joins[1 - accepted].json().error).toBe("RALLY_FULL");

    advance(1);
    expect((await requestRally(first, `/${rallyId}/recall`)).json().marches[0]).toMatchObject({
        phase: "returning",
        result: { outcome: "recalled" },
    });
    expect((await requestRally(first, `/${rallyId}/join`, { army })).json().error).toBe(
        "ALREADY_JOINED"
    );
    const second = await requestRally(remaining, `/${rallyId}/join`, { army });
    expect(second.statusCode).toBe(201);
    const joinMarch = second.json().marches[0];
    expect((await requestRally(remaining)).json()).toEqual({
        rallies: [
            {
                rallyId,
                leaderBaseId: leader.id,
                spawnId,
                launchAt,
                arrivesAt,
                phase: "gathering",
                participantBaseIds: [leader.id, remaining.id],
            },
        ],
    });

    timestamp = Date.parse(launchAt) + 1000;
    expect((await requestRally(remaining)).json().rallies[0].phase).toBe("marching");
    expect((await requestRally(remaining, `/${rallyId}/recall`)).json().error).toBe(
        "MARCH_NOT_RECALLABLE"
    );
    expect(
        (
            await app.inject({
                method: "POST",
                url: `${remaining.url}/alliance/leave`,
                headers: remaining.headers,
            })
        ).statusCode
    ).toBe(200);
    expect((await requestRally(leader)).json().rallies[0].participantBaseIds).toEqual([
        leader.id,
        remaining.id,
    ]);

    timestamp = Math.max(Date.parse(march.returnsAt), Date.parse(joinMarch.returnsAt));
    expect((await requestRally(leader)).json()).toEqual({ rallies: [] });
    for (const participant of [leader, remaining]) {
        expect(await reports(participant)).toEqual([
            expect.objectContaining({
                type: "march.fought",
                payload: expect.objectContaining({
                    rallyId,
                    result: expect.objectContaining({ winner: "attacker" }),
                    reward: { alpha: 7, items: { "crate-alpha": 2 } },
                    profiles: {
                        [leader.id]: await identity(leader),
                        [remaining.id]: await identity(remaining),
                    },
                }),
            }),
        ]);
    }
});

it("replays a joiner's building modifiers from join, not launch", async () => {
    const leader = await player();
    const joiner = await player();
    await allies(leader, joiner);
    const upgrade = () =>
        app.inject({
            method: "POST",
            url: `${joiner.url}/builds`,
            headers: joiner.headers,
            payload: { buildingId: "armory" },
        });
    expect((await upgrade()).statusCode).toBe(201);
    advance(60);

    const army = { "unit-a": 1 };
    const started = await requestRally(leader, "", { spawnId: "spawn-2", army, waitSeconds });
    expect(started.statusCode).toBe(201);
    const { rallyId, launchAt, arrivesAt } = started.json().marches[0];
    advance(1);
    const joined = await requestRally(joiner, `/${rallyId}/join`, { army });
    expect(joined.statusCode).toBe(201);
    expect(joined.json().buildings.armory).toEqual([1]);

    expect((await upgrade()).statusCode).toBe(201);
    timestamp = Date.parse(launchAt) - 1000;
    expect((await getBase(joiner)).buildings.armory).toEqual([2]);

    timestamp = Date.parse(arrivesAt);
    expect((await getBase(joiner)).marches[0].result).toMatchObject({
        outcome: "fought",
        winner: "attacker",
    });
});

it("locks nobody else in a gathering rally when its leader or a joiner leaves", async () => {
    const [leader, joiner, defender] = [await player(), await player(), await player()];
    const founder = await player();
    const allianceId = await allies(founder, leader);
    await admit(joiner, allianceId, founder);
    const { rallyId, arrivesAt } = await rallyOn({ baseId: defender.id }, leader, joiner);

    // It is the launch that judges them, and it locks everybody itself.
    await transactions.run(async ({ bases }) => {
        await bases.lockByIds([leader.id, defender.id]);
        expect((await postAlliance(joiner, "/leave", {})).statusCode).toBe(200);
    });
    await transactions.run(async ({ bases }) => {
        await bases.lockByIds([joiner.id, defender.id]);
        expect((await postAlliance(leader, "/leave", {})).statusCode).toBe(200);
    });

    timestamp = arrivesAt;
    expect(await reports(defender)).toEqual([]);
    for (const { rally, result } of [
        (await getBase(leader)).marches[0],
        (await getBase(joiner)).marches[0],
    ].map((march) => ({ rally: march.rallyId, result: march.result }))) {
        expect({ rally, result }).toEqual({ rally: rallyId, result: { outcome: "recalled" } });
    }
});

type RallyTimes = { startedAt: string; arrivesAt: string };

const postAlliance = (owner: Player, path: string, payload: object) =>
    app.inject({
        method: "POST",
        url: `${owner.url}/alliance${path}`,
        headers: owner.headers,
        payload,
    });

/**
 * Runs `enter`, which makes `base` a member, up to where it drops the base's request to join, and
 * then saves `other` after the landing, which has to wait for it.
 */
async function saveWhileJoining(
    { base, other, arrivesAt }: { base: Player; other: Player; arrivesAt: number },
    enter: () => ReturnType<typeof postAlliance>
) {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = transactions.run(async ({ alliances }) => {
        await alliances.saveRequest((await alliances.findRequest(base.id))!);
        held.resolve();
        await release.promise;
    });
    await held.promise;
    const joining = (async () => enter())();
    let saved = false;
    let saving: ReturnType<typeof saveBase> | undefined;
    try {
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like 'delete from "alliance_join_requests"%'`,
            1
        );
        // After the landing, a participant is settled and saved. Without the join it would decide
        // that it fought, and keep the loot.
        timestamp = arrivesAt + 1;
        saving = (async () => saveBase(other))().finally(() => {
            saved = true;
        });
        await expect
            .poll(async () => {
                const { rows } = await database.db.execute(`
                    select from pg_stat_activity where datname = current_database()
                    and wait_event_type = 'Lock' and query like '%from "bases"%for update'
                `);
                return saved || rows.length > 0;
            }, WAIT)
            .toBe(true);
    } finally {
        release.resolve();
    }
    await holder;
    const joined = await joining;
    expect([200, 201], joined.body).toContain(joined.statusCode);
    expect((await saving)?.statusCode).toBe(200);
}

it.each([
    ["just before the landing", ({ arrivesAt }: RallyTimes) => Date.parse(arrivesAt) - 1],
    // Its clock is behind that of the server which took the rally.
    ["before the rally's start", ({ startedAt }: RallyTimes) => Date.parse(startedAt) - 1],
])("holds a rally back while its target joins, planned %s", async (_name, plannedAt) => {
    const [leader, joiner, target] = [await player(), await player(), await player()];
    const allianceId = await allies(leader, joiner);
    const army = { "unit-a": 2 };
    const started = await requestRally(leader, "", { baseId: target.id, army, waitSeconds });
    const [{ rallyId, startedAt, arrivesAt }] = started.json().marches;
    advance(1);
    expect((await requestRally(joiner, `/${rallyId}/join`, { army })).statusCode).toBe(201);
    expect((await postAlliance(target, "/request", { allianceId })).statusCode).toBe(200);

    // The approval waits for a lock until just before the landing, which is its date.
    timestamp = plannedAt({ startedAt, arrivesAt });
    await saveWhileJoining(
        { base: target, other: joiner, arrivesAt: Date.parse(arrivesAt) },
        async () => {
            const [approved] = await behindBaseLock(
                database.db,
                target.id,
                () => [postAlliance(leader, "/approve", { baseId: target.id })],
                () => {
                    timestamp = Date.parse(arrivesAt) - 1;
                }
            );
            return approved;
        }
    );

    // They are allied at the landing, for every base that took part: nobody fought.
    const missed = { outcome: "no-target" };
    expect(await reports(target)).toMatchObject([
        { type: "base.attacked", payload: { rallyId, result: missed } },
    ]);
    for (const participant of [leader, joiner]) {
        expect((await getBase(participant)).marches[0].result).toEqual(missed);
    }
});

/** A rally of `leader` on `target` or a spawn, with the joiners' troops in it. */
async function rallyOn(
    target: { baseId: string } | { spawnId: string },
    leader: Player,
    ...joiners: Array<Player>
) {
    const army = { "unit-a": 2 };
    const started = await requestRally(leader, "", { ...target, army, waitSeconds });
    expect(started.statusCode, started.body).toBe(201);
    const [{ rallyId, launchAt, arrivesAt }] = started.json().marches;
    for (const joiner of joiners) {
        const joined = await requestRally(joiner, `/${rallyId}/join`, { army });
        expect(joined.statusCode, joined.body).toBe(201);
    }
    return { rallyId, launchAt: Date.parse(launchAt), arrivesAt: Date.parse(arrivesAt) };
}

/** Its request to join the alliance, approved by `by`. */
async function admit(owner: Player, allianceId: string, by: Player) {
    expect((await postAlliance(owner, "/request", { allianceId })).statusCode).toBe(200);
    const approved = await postAlliance(by, "/approve", { baseId: owner.id });
    expect(approved.statusCode, approved.body).toBe(200);
}

const resultOf = async (owner: Player) => (await getBase(owner)).marches[0].result;

type Side = "leader" | "joiner" | "target";
/** How far the clocks of the two servers in these tests are apart. */
const BEHIND_MS = 5000;

it.each<Side>(["target", "leader", "joiner"])(
    "doesn't recall a rally whose landing a server with a clock ahead has saved for its %s",
    async (saved) => {
        const sides = { leader: await player(), joiner: await player(), target: await player() };
        const { leader, joiner, target } = sides;
        await allies(leader, joiner);
        const { rallyId, arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner);

        timestamp = arrivesAt + BEHIND_MS - 1;
        expect((await saveBase(sides[saved])).statusCode).toBe(200);
        timestamp = arrivesAt - 1;
        expect((await requestRally(leader, `/${rallyId}/recall`, {})).json().error).toBe(
            "MARCH_NOT_RECALLABLE"
        );

        timestamp = arrivesAt + BEHIND_MS;
        expect(await reports(target)).toMatchObject([
            { type: "base.attacked", payload: { rallyId, result: { outcome: "fought" } } },
        ]);
        for (const participant of [leader, joiner]) {
            expect((await resultOf(participant)).outcome).toBe("fought");
        }
    }
);

it("doesn't recall a rally whose win at a spawn is saved for a joiner", async () => {
    const [leader, joiner] = [await player(), await player()];
    await allies(leader, joiner);
    const { rallyId, arrivesAt } = await rallyOn({ spawnId: "spawn-2" }, leader, joiner);

    timestamp = arrivesAt;
    expect((await saveBase(joiner)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    expect((await requestRally(leader, `/${rallyId}/recall`, {})).json().error).toBe(
        "MARCH_NOT_RECALLABLE"
    );

    timestamp = arrivesAt;
    for (const participant of [leader, joiner]) {
        expect((await resultOf(participant)).outcome).toBe("fought");
    }
});

it("still recalls a rally before its landing when a clock ahead has saved its bases", async () => {
    const [leader, joiner, turned] = [await player(), await player(), await player()];
    const target = await player();
    const allianceId = await allies(leader, joiner);
    await admit(turned, allianceId, leader);
    const { rallyId, arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner, turned);
    expect((await requestRally(turned, `/${rallyId}/recall`, {})).statusCode).toBe(200);

    // The landing is over for the one that turned back, but it decides nothing about it.
    timestamp = arrivesAt + 1;
    expect((await saveBase(turned)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    for (const owner of [leader, joiner, target]) {
        expect((await saveBase(owner)).statusCode).toBe(200);
    }
    timestamp = arrivesAt - BEHIND_MS;
    expect((await requestRally(leader, `/${rallyId}/recall`, {})).statusCode).toBe(200);

    timestamp = arrivesAt + 1;
    expect(await reports(target)).toEqual([]);
    for (const participant of [leader, joiner]) {
        expect(await resultOf(participant)).toEqual({ outcome: "recalled" });
    }
});

const deleteAccount = async ({ accountId }: Player) => {
    const deletesAt = new Date(timestamp - BEHIND_MS).toISOString();
    await database.db.execute(`
        update accounts set deletion_requested_at = '${deletesAt}', deletes_at = '${deletesAt}'
        where id = '${accountId}'
    `);
    return prune();
};

it.each([
    ["is kicked", (target: Player, by: Player) => postAlliance(by, "/kick", { baseId: target.id })],
    ["leaves", (target: Player) => postAlliance(target, "/leave", {})],
    ["is left by a disband", (_target: Player, by: Player) => postAlliance(by, "/disband", {})],
    ["is deleted", (target: Player) => deleteAccount(target)],
])("ends a landing alike for every base when its allied target %s", async (_name, change) => {
    const [leader, joiner, target] = [await player(), await player(), await player()];
    const allianceId = await allies(leader, joiner);
    const { arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner);
    timestamp = arrivesAt - BEHIND_MS;
    await admit(target, allianceId, leader);

    // They are allied at the landing, which a server with a clock ahead saves for one of them.
    timestamp = arrivesAt + 1;
    expect((await saveBase(joiner)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    const changed = await change(target, leader);
    expect(changed.statusCode, changed.body).toBe(200);

    // The leader's result is worked out from the target, which isn't saved yet.
    timestamp = arrivesAt + BEHIND_MS;
    for (const participant of [leader, joiner]) {
        expect(await resultOf(participant)).toEqual({ outcome: "no-target" });
    }
});

it("ends a landing alike for every base when its target joins after it was saved", async () => {
    const [leader, joiner, target] = [await player(), await player(), await player()];
    const allianceId = await allies(leader, joiner);
    const { arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner);

    timestamp = arrivesAt + 1;
    expect((await saveBase(joiner)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    await admit(target, allianceId, leader);

    timestamp = arrivesAt + BEHIND_MS;
    expect(await reports(target)).toMatchObject([
        { type: "base.attacked", payload: { result: { outcome: "fought" } } },
    ]);
    for (const participant of [leader, joiner]) {
        expect((await resultOf(participant)).outcome).toBe("fought");
    }
});

it("takes no join into a rally that has landed by a clock ahead", async () => {
    const [leader, late, target] = [await player(), await player(), await player()];
    await allies(leader, late);
    const { rallyId, launchAt, arrivesAt } = await rallyOn({ baseId: target.id }, leader);

    timestamp = arrivesAt;
    expect((await saveBase(target)).statusCode).toBe(200);
    timestamp = launchAt - 60_000;
    const joined = await requestRally(late, `/${rallyId}/join`, { army: { "unit-a": 2 } });
    expect(joined.json().error).toBe("RALLY_NOT_GATHERING");
});

const post = (owner: Player, path: string, payload: object) =>
    app.inject({ method: "POST", url: owner.url + path, headers: owner.headers, payload });

it("keeps the losses of an ally that is kicked after its host's fight was saved", async () => {
    const [host, ally, attacker] = [await player(), await player(), await player()];
    await allies(host, ally);
    const troops = { "unit-a": 10 };
    const helped = await post(ally, "/reinforcements", { baseId: host.id, army: troops });
    expect(helped.statusCode, helped.body).toBe(201);
    timestamp = Date.parse(helped.json().reinforcing[0].arrivesAt);
    const sent = await post(attacker, "/marches", { baseId: host.id, army: { "unit-a": 5 } });
    expect(sent.statusCode, sent.body).toBe(201);
    const arrivesAt = Date.parse(sent.json().marches[0].arrivesAt);

    timestamp = arrivesAt + 1;
    expect((await saveBase(host)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    expect((await postAlliance(host, "/kick", { baseId: ally.id })).statusCode).toBe(200);

    const [{ payload }] = await reports(host);
    const lost = payload.allyLosses[ally.id]["unit-a"];
    expect(lost).toBeGreaterThan(0);
    // Not all of them, or the fight itself would have sent them home.
    expect(lost).toBeLessThan(10);
    advance(3600);
    expect((await getBase(ally)).units).toEqual({ "unit-a": 10 - lost });
});

type Join = (base: Player, member: Player, allianceId: string) => ReturnType<typeof postAlliance>;
const approval: Join = (base, member) => postAlliance(member, "/approve", { baseId: base.id });
const openJoin: Join = async (base, member, allianceId) => {
    await app.inject({
        method: "PATCH",
        url: `${member.url}/alliance/join-settings`,
        headers: member.headers,
        payload: { joinPolicy: "open" },
    });
    return postAlliance(base, "/join", { allianceId });
};
const acceptedInvite: Join = async (base, member, allianceId) => {
    await postAlliance(member, "/sent-invites", { baseId: base.id });
    return postAlliance(base, "/invites/accept", { allianceId });
};

/** A launched rally on `target`, and just before its landing the leader has left its alliance. */
async function rallyWithoutLeader() {
    const [leader, joiner, target] = [await player(), await player(), await player()];
    // It leads the alliance, so that the leader of the rally can leave.
    const founder = await player();
    await admit(leader, await allies(founder, joiner), founder);
    const { launchAt, arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner);
    timestamp = launchAt + 1;
    expect((await saveBase(leader)).statusCode).toBe(200);
    expect((await postAlliance(leader, "/leave", {})).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    return { leader, joiner, target, arrivesAt };
}

it.each([
    ["is approved", approval],
    ["joins openly", openJoin],
    ["accepts an invite", acceptedInvite],
])("holds a rally back while its leader %s into its target's alliance", async (_name, enter) => {
    const { leader, joiner, target, arrivesAt } = await rallyWithoutLeader();
    const allianceId = await allies(target, await player());
    expect((await postAlliance(leader, "/request", { allianceId })).statusCode).toBe(200);

    await saveWhileJoining({ base: leader, other: joiner, arrivesAt }, () =>
        enter(leader, target, allianceId)
    );

    for (const participant of [leader, joiner]) {
        expect(await resultOf(participant)).toEqual({ outcome: "no-target" });
    }
});

it("holds a rally back while its target joins the alliance its leader moved to", async () => {
    const { leader, joiner, target, arrivesAt } = await rallyWithoutLeader();
    const member = await player();
    const allianceId = await allies(member, await player());
    await admit(leader, allianceId, member);
    expect((await postAlliance(target, "/request", { allianceId })).statusCode).toBe(200);

    await saveWhileJoining({ base: target, other: joiner, arrivesAt }, () =>
        approval(target, member, allianceId)
    );

    for (const participant of [leader, joiner]) {
        expect(await resultOf(participant)).toEqual({ outcome: "no-target" });
    }
});

it("locks nobody else in a rally on its way when one that joined it leaves", async () => {
    const [leader, joiner, target] = [await player(), await player(), await player()];
    await allies(leader, joiner);
    const { launchAt, arrivesAt } = await rallyOn({ baseId: target.id }, leader, joiner);
    timestamp = launchAt;
    expect((await saveBase(leader)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;

    await transactions.run(async ({ bases }) => {
        await bases.lockByIds([leader.id, target.id]);
        expect((await postAlliance(joiner, "/leave", {})).statusCode).toBe(200);
    });

    timestamp = arrivesAt;
    expect((await resultOf(joiner)).outcome).toBe("fought");
});

it("locks the bases of a rally while its leader founds an alliance", async () => {
    const { leader, joiner, target } = await rallyWithoutLeader();

    for (const { id } of [joiner, target]) {
        const [founded] = await behindBaseLock(database.db, id, () => [
            postAlliance(leader, "", { name: `founded beside ${id}` }),
        ]);
        expect(founded.statusCode, founded.body).toBe(201);
        expect((await postAlliance(leader, "/leave", {})).statusCode).toBe(200);
    }
});

it("ends a landing alike for every base when its leader leaves its target's alliance", async () => {
    const { leader, joiner, target, arrivesAt } = await rallyWithoutLeader();
    await admit(leader, await allies(target, await player()), target);

    timestamp = arrivesAt + 1;
    expect((await saveBase(joiner)).statusCode).toBe(200);
    timestamp = arrivesAt - 1;
    expect((await postAlliance(leader, "/leave", {})).statusCode).toBe(200);

    timestamp = arrivesAt + BEHIND_MS;
    expect(await reports(target)).toMatchObject([
        { type: "base.attacked", payload: { result: { outcome: "no-target" } } },
    ]);
    expect(await resultOf(leader)).toEqual({ outcome: "no-target" });
});

/** An attack without a rally, and when it lands. */
async function attackOn(target: Player, attacker: Player) {
    const army = { "unit-a": 5 };
    const sent = await post(attacker, "/marches", { baseId: target.id, army });
    expect(sent.statusCode, sent.body).toBe(201);
    return Date.parse(sent.json().marches.at(-1).arrivesAt);
}

it("holds an attack back while its target joins the attacker's alliance", async () => {
    const [attacker, target] = [await player(), await player()];
    const allianceId = await allies(attacker, await player());
    const arrivesAt = await attackOn(target, attacker);
    timestamp = arrivesAt - 1;
    expect((await postAlliance(target, "/request", { allianceId })).statusCode).toBe(200);

    await saveWhileJoining({ base: target, other: attacker, arrivesAt }, () =>
        approval(target, attacker, allianceId)
    );

    expect(await resultOf(attacker)).toEqual({ outcome: "no-target" });
    expect(await reports(target)).toMatchObject([
        { type: "base.attacked", payload: { result: { outcome: "no-target" } } },
    ]);
});

it.each(["approval", "leave"])(
    "locks the bases of a rally launched while its target's %s waits for its locks",
    async (change) => {
        const [founder, member, attacker] = [await player(), await player(), await player()];
        const allianceId = await allies(founder, await player());
        const attackers = await allies(attacker, await player());
        expect((await postAlliance(member, "/request", { allianceId })).statusCode).toBe(200);
        if (change === "leave") {
            expect((await approval(member, founder, allianceId)).statusCode).toBe(200);
        }

        const start = () =>
            change === "leave"
                ? postAlliance(member, "/leave", {})
                : approval(member, founder, allianceId);
        let changing: ReturnType<typeof postAlliance> | undefined;
        await database.db.transaction(async (holder) => {
            await holder.execute(`select from bases where id = '${attacker.id}' for update`);
            const { rows } = await holder.execute<{ pid: number }>(
                "select pg_backend_pid() as pid"
            );
            // It has planned its locks without the rally, which is added before it gets them.
            await transactions.run(async ({ bases, attacks, rallies }) => {
                await bases.lockByIds([member.id]);
                changing = (async () => start())();
                await expectRowLockWaiters(database.db, "bases", 1);
                const { rally, attack } = startBaseRally(
                    pack,
                    (await bases.findById(attacker.id))!,
                    {
                        id: randomUUID(),
                        launchId: randomUUID(),
                        target: (await bases.findById(member.id))!,
                        waitSeconds,
                    },
                    { "unit-a": 1 },
                    attackers,
                    clock.now()
                );
                await rallies.insert(rally);
                await attacks.add(member.id, attack);
                await rallies.launch(rally.id, [attacker.id]);
            });
            // So it starts over, and waits for the attacker.
            await expectSessions(database.db, `${rows[0].pid} = any(pg_blocking_pids(pid))`, 1);
        });
        const changed = await changing!;
        expect(changed.statusCode, changed.body).toBe(200);
    }
);

it("approves the target of a march without a lock on its attacker", async () => {
    const [founder, target, attacker] = [await player(), await player(), await player()];
    const allianceId = await allies(founder, await player());
    await attackOn(target, attacker);
    expect((await postAlliance(target, "/request", { allianceId })).statusCode).toBe(200);

    await transactions.run(async ({ bases }) => {
        await bases.lockByIds([attacker.id]);
        expect((await approval(target, founder, allianceId)).statusCode).toBe(200);
    });
});

it("approves a base without a lock on the alliance's other rallies", async () => {
    const [founder, leader, target] = [await player(), await player(), await player()];
    const asking = await player();
    const allianceId = await allies(founder, leader);
    await rallyOn({ baseId: target.id }, leader);
    expect((await postAlliance(asking, "/request", { allianceId })).statusCode).toBe(200);

    await transactions.run(async ({ bases }) => {
        await bases.lockByIds([leader.id, target.id]);
        expect((await approval(asking, founder, allianceId)).statusCode).toBe(200);
    });
});
