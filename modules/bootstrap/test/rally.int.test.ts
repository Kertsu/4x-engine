import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { joinRally, startSpawnRally, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { withoutJoins } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { behindAllianceLock, behindBaseLock } from "./postgres-locks.js";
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
                grants: { marches: 1, rallySize: 6 },
            })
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
    const { headers } = await createAccount(app);
    const base = (await app.inject({ method: "POST", url: "/bases", headers })).json<{
        id: string;
    }>();
    await transactions.run(async ({ bases }) => {
        const stored = (await bases.findByIdForUpdate(base.id))!;
        await bases.update({ ...stored, units: { "unit-a": 10 } });
    });
    return { id: base.id, headers, url: `/bases/${base.id}` };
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
    const rally = await transactions.run(async ({ bases, rallies, spawns }) => {
        const leaderBase = (await bases.findByIdForUpdate(leader.id))!;
        const started = startSpawnRally(
            pack,
            leaderBase,
            { id: rallyId, spawnId, waitSeconds },
            army,
            allianceId,
            clock.now()
        );
        await rallies.insert(started.rally);
        await spawns.addArrival(started.arrival);
        await bases.update(started.base);
        return started.rally;
    });
    await transactions.run(async ({ bases, rallies, spawns }) => {
        const point = { worldId: rally.worldId, spawnId };
        expect(await spawns.arrivals(rally.arrivesAt, [point])).toEqual([
            { ...point, marchId: rallyId, rallyId, arrivesAt: rally.arrivesAt },
        ]);
        const [stored] = await rallies.findByIds([rallyId]);
        const joinerBase = (await bases.findByIdForUpdate(joiner.id))!;
        const joined = joinRally(pack, joinerBase, stored, joinId, army, allianceId, clock.now());
        await rallies.addJoin(rallyId, joined.join);
        await bases.update(joined.base);
    });

    timestamp = rally.arrivesAt.getTime();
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

it("shows one private base rally roster and retains the landing until every march can replay it", async () => {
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
    expect((await saveBase(leader)).statusCode).toBe(200);

    advance(25 * 3600);
    expect(await transactions.runAlone(({ attacks }) => attacks.prune(clock.now()))).toBe(0);
    expect((await prune()).json().baseAttacks).toBe(1);
    const profiles = { ...participants, [defender.id]: await identity(defender) };
    expect(await reports(joiner)).toMatchObject([
        { type: "march.fought", payload: { rallyId, reward: { alpha: 100 }, profiles } },
    ]);
    expect(await reports(leader)).toMatchObject([
        { type: "march.fought", payload: { rallyId, reward: { alpha: 200 }, profiles } },
    ]);
    await transactions.run(async ({ attacks, rallies }) => {
        expect(await attacks.result(rallyId)).toBeNull();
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

it("locks a gathering rally's defender when its leader leaves", async () => {
    const leader = await player();
    const joiner = await player();
    const defender = await player();
    await allies(leader, joiner);
    const army = { "unit-a": 2 };
    const started = await requestRally(leader, "", { baseId: defender.id, army, waitSeconds });
    expect(started.statusCode).toBe(201);
    const [{ arrivesAt }] = started.json().marches;

    const [left] = await behindBaseLock(database.db, defender.id, () => [
        app.inject({
            method: "POST",
            url: `${leader.url}/alliance/leave`,
            headers: leader.headers,
        }),
    ]);
    expect(left.statusCode).toBe(200);
    timestamp = Date.parse(arrivesAt);
    expect(await reports(defender)).toEqual([]);
});

type RallyTimes = { startedAt: string; arrivesAt: string };

const postAlliance = (owner: Player, path: string, payload: object) =>
    app.inject({
        method: "POST",
        url: `${owner.url}/alliance${path}`,
        headers: owner.headers,
        payload,
    });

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

    // The approval waits for a lock until just before the landing, which is its date, and stops
    // where it drops the request.
    timestamp = plannedAt({ startedAt, arrivesAt });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = transactions.run(async ({ alliances }) => {
        await alliances.saveRequest((await alliances.findRequest(target.id))!);
        held.resolve();
        await release.promise;
    });
    await held.promise;
    const approving = behindBaseLock(
        database.db,
        target.id,
        () => [postAlliance(leader, "/approve", { baseId: target.id })],
        () => {
            timestamp = Date.parse(arrivesAt) - 1;
        }
    );
    let saved = false;
    let saving: ReturnType<typeof saveBase> | undefined;
    try {
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like 'delete from "alliance_join_requests"%'`,
            1
        );
        // After the landing, a participant is settled and saved. Without the approval it would
        // decide that it fought, and keep the loot.
        timestamp = Date.parse(arrivesAt) + 1;
        saving = (async () => saveBase(joiner))().finally(() => {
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
    expect((await approving)[0].statusCode).toBe(200);
    expect((await saving)?.statusCode).toBe(200);

    // They are allied at the landing, for every base that took part: nobody fought.
    const missed = { outcome: "no-target" };
    expect(await reports(target)).toMatchObject([
        { type: "base.attacked", payload: { rallyId, result: missed } },
    ]);
    for (const participant of [leader, joiner]) {
        expect((await getBase(participant)).marches[0].result).toEqual(missed);
    }
});
