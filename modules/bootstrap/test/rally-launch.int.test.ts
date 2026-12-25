import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    ARRIVAL_KINDS,
    ArrivalGuard,
    baseLaunchArrivals,
    launchArrivals,
    type ArrivalKind,
} from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    endOf,
    MAX_TRIES,
    type RallyRepository,
} from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { allianceOf } from "./alliance-players.js";
import {
    arrivalDatabase,
    endedArrivals,
    listed,
    settledAt,
    startWorker,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import {
    attackPack,
    attackPlayer,
    RALLY_WAIT_SECONDS,
    removePack,
    type AttackPlayer,
} from "./attack-players.js";
import { inBaseLockOrder } from "./postgres-locks.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    // Without a cooldown, which keeps a stint for a while by itself.
    packDir = await attackPack({ allianceCooldownSeconds: undefined });
});
afterAll(() => removePack(packDir));

/** A server without an arrivals worker, whose clock is `skewMs` ahead of the test's. */
async function server(skewMs = 0): Promise<FastifyInstance> {
    const started = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: packDir,
        clock: { now: () => addMilliseconds(state.now, skewMs) },
        adminToken: "admin",
        maintenanceToken: "maintenance",
        pruneMarginMs: 0,
    });
    onTestFinished(() => started.close());
    return started;
}

beforeEach(async () => {
    app = await server();
});

const player = (place: Parameters<typeof attackPlayer>[2]) => attackPlayer(app, state, place);

const worker = (kinds: ReadonlyArray<ArrivalKind> = ARRIVAL_KINDS) =>
    startWorker(state, kinds, { pack: loadContentPack(packDir) });

/** A worker that fails every launch. */
const failing = () =>
    worker([
        ...ARRIVAL_KINDS.filter(({ apply }) => apply !== launchArrivals.apply),
        ...[launchArrivals, baseLaunchArrivals].map((kind) => ({
            ...kind,
            apply: () => Promise.reject(new Error("told to fail")),
        })),
    ]);

const joinRally = (joiner: AttackPlayer, rallyId: string, count = 5, on = app) =>
    joiner.call("POST", `/rallies/${rallyId}/join`, { army: { "unit-a": count } }, on);

const recall = (owner: AttackPlayer, rallyId: string, on = app) =>
    owner.call("POST", `/rallies/${rallyId}/recall`, {}, on);

type Target = { baseId: string } | { spawnId: string };

/**
 * An alliance whose founder stays at home, and a rally of `leader` with `joiner`, 5 units each, on
 * a base or a spawn. The clock stands at the join.
 */
async function rallyOn(target: Target) {
    const founder = await player({ at: [3, 0] });
    const leader = await player({ at: [6, 0] });
    const joiner = await player({ at: [9, 0] });
    const allianceId = await allianceOf(founder, leader, joiner);
    const started = await leader.call("POST", "/rallies", {
        ...target,
        waitSeconds: RALLY_WAIT_SECONDS,
        army: { "unit-a": 5 },
    });
    expect(started.statusCode, started.body).toBe(201);
    const [march] = started.json<{ marches: Array<Record<string, string>> }>().marches;
    const { rallyId } = march;
    const joined = await joinRally(joiner, rallyId);
    expect(joined.statusCode, joined.body).toBe(201);

    return {
        founder,
        leader,
        joiner,
        allianceId,
        rallyId,
        launchAt: new Date(march.launchAt),
        arrivesAt: new Date(march.arrivesAt),
    };
}

/** The same on a base of a stranger, who defends it with a unit. */
async function rallyOnBase() {
    const target = await player({ at: [0, 0], units: 1, defends: true });
    return { target, ...(await rallyOn({ baseId: target.id })) };
}

/** The launches on the list, with the bases each lists. */
async function launches() {
    const { rows } = await state.database.execute<{ id: string; bases: Array<string> }>(`
        select arrivals.id, array_agg(base_id::text order by base_id) as bases
        from arrivals join arrival_bases on arrival_id = arrivals.id
        where kind in ('rally-launch', 'base-rally-launch') group by arrivals.id
    `);
    return rows;
}

const idsOf = (...owners: Array<{ id: string }>) => owners.map(({ id }) => id).toSorted();

/** Who set out, as the launch saved it, with the leader; null until it is processed. */
async function roster(): Promise<Array<string> | null> {
    const [rally] = await state.database.select().from(schema.rallies);
    const joins = await state.database.select().from(schema.rallyJoins);
    return rally.launched === null
        ? null
        : [
              ...(rally.launched ? [rally.leaderBaseId] : []),
              ...joins.filter(({ launched }) => launched).map(({ baseId }) => baseId),
          ].toSorted((left, right) => (left < right ? -1 : 1));
}

const marchOf = async (owner: AttackPlayer) => (await owner.view()).marches[0];
const typesOf = async (owner: AttackPlayer) => (await owner.inbox()).map(({ type }) => type);

/** Whether the base has everything at home again, and heard only of a march that came back. */
async function expectHomeWhole(owner: AttackPlayer) {
    expect(await owner.view()).toMatchObject({
        units: { "unit-a": 10 },
        marches: [{ result: { outcome: "recalled" }, phase: "done" }],
    });
}

describe("the launch on the list", () => {
    it("lists everyone in the rally and its target, and follows joins and recalls", async () => {
        const { target, founder, leader, joiner, rallyId } = await rallyOnBase();
        const [{ id, bases }] = await launches();
        expect(bases).toEqual(idsOf(target, leader, joiner));

        expect((await joinRally(founder, rallyId)).statusCode).toBe(201);
        expect(await launches()).toEqual([{ id, bases: idsOf(target, leader, joiner, founder) }]);
        expect((await recall(joiner, rallyId)).statusCode).toBe(200);
        expect(await launches()).toEqual([{ id, bases: idsOf(target, leader, founder) }]);
        expect((await recall(leader, rallyId)).statusCode).toBe(200);
        expect(await launches()).toEqual([]);
        expect(await waitingIds(state)).toEqual([]);
    });

    it("is at the spawn's point of the map", async () => {
        const { leader, joiner } = await rallyOn({ spawnId: "spawn-1" });

        const rows = await state.database.select().from(schema.arrivals);
        expect(rows).toMatchObject([{ kind: "rally-launch", pointId: "spawn:spawn-1" }]);
        expect((await launches())[0].bases).toEqual(idsOf(leader, joiner));
    });
});

describe("a launch", () => {
    it.each(["the worker", "a request"])(
        "saves who sets out once, by %s, and nothing changes it any more",
        async (by) => {
            const { target, leader, joiner, rallyId, launchAt, arrivesAt } = await rallyOnBase();
            state.now = launchAt;

            if (by === "the worker") {
                expect(await worker().processDue()).toMatchObject({ applied: 1 });
            } else {
                await target.view();
            }

            expect(await roster()).toEqual(idsOf(leader, joiner));
            expect(await waitingIds(state)).toEqual([rallyId]);
            for (const base of [target, leader, joiner]) {
                expect(await settledAt(state, base.id)).toEqual(launchAt);
            }
            state.now = addMilliseconds(launchAt, 1);
            expect((await joiner.post("/leave")).statusCode).toBe(200);
            expect((await leader.post("/leave")).statusCode).toBe(200);
            state.now = arrivesAt;
            const [{ type, payload }] = await target.inbox();
            expect(type).toBe("base.attacked");
            expect(payload).toMatchObject({ participantBaseIds: [leader.id, joiner.id] });
            for (const owner of [leader, joiner]) {
                expect((await marchOf(owner)).result?.outcome).toBe("fought");
            }
        }
    );

    it("judges who is a member as of its time, however late it is", async () => {
        const { target, leader, joiner, launchAt, arrivesAt } = await rallyOnBase();
        state.now = addSeconds(launchAt, 10);
        // They are still in it at the launch, which nobody has processed yet.
        expect((await joiner.post("/leave")).statusCode).toBe(200);
        expect((await leader.post("/leave")).statusCode).toBe(200);
        expect(await roster()).toBeNull();

        state.now = addSeconds(launchAt, 20);
        expect(await worker().processDue()).toMatchObject({ applied: 1 });

        expect(await roster()).toEqual(idsOf(leader, joiner));
        state.now = arrivesAt;
        expect(await typesOf(target)).toEqual(["base.attacked"]);
    });

    it("turns back one that left before, and sends the others on", async () => {
        const { target, leader, joiner, launchAt, arrivesAt } = await rallyOnBase();
        state.now = addMilliseconds(launchAt, -1);
        expect((await joiner.post("/leave")).statusCode).toBe(200);
        state.now = addSeconds(launchAt, 5);
        expect(await worker().processDue()).toMatchObject({ applied: 1 });

        expect(await roster()).toEqual([leader.id]);
        const marches = await state.database.select().from(schema.marches);
        expect(marches.find(({ baseId }) => baseId === joiner.id)).toMatchObject({
            result: { outcome: "recalled" },
            arrivesAt: launchAt,
        });
        state.now = arrivesAt;
        const [{ payload }] = await target.inbox();
        expect(payload).toMatchObject({ participantBaseIds: [leader.id] });
        await expectHomeWhole(joiner);
    });

    it("cancels the rally when its leader left before", async () => {
        const { target, leader, joiner, launchAt, arrivesAt } = await rallyOnBase();
        state.now = addMilliseconds(launchAt, -1);
        expect((await leader.post("/leave")).statusCode).toBe(200);
        state.now = launchAt;
        expect(await worker().processDue()).toMatchObject({ applied: 1 });

        expect(await roster()).toEqual([]);
        expect((await target.view()).incoming).toEqual([]);
        state.now = addSeconds(arrivesAt, 1);
        await expectHomeWhole(leader);
        await expectHomeWhole(joiner);
        expect(await target.inbox()).toEqual([]);
    });

    it("comes before a fight that is overdue too when the target looks", async () => {
        const { target, leader, joiner, arrivesAt } = await rallyOnBase();
        state.now = addSeconds(arrivesAt, 600);
        // The target has sent its garrison nowhere: what it does now comes after the fight.
        const emptied = await target.call("PUT", "/formations/0", {
            army: {},
            defends: false,
        });

        expect(emptied.statusCode, emptied.body).toBe(200);
        const [report] = await target.inbox();
        expect(report).toMatchObject({
            type: "base.attacked",
            at: arrivesAt.toISOString(),
            payload: {
                participantBaseIds: [leader.id, joiner.id],
                result: { defenderLosses: { "unit-a": 1 } },
            },
        });
        expect((await target.view()).units["unit-a"] ?? 0).toBe(0);
    });

    it("comes before a march that reaches the spawn after the rally", async () => {
        const { leader, joiner, launchAt } = await rallyOn({ spawnId: "spawn-1" });
        const rival = await player({ at: [12, 0] });
        state.now = addSeconds(launchAt, 10);
        const sent = await rival.call("POST", "/marches", {
            spawnId: "spawn-1",
            army: { "unit-a": 5 },
        });
        expect(sent.statusCode, sent.body).toBe(201);
        // The rival isn't in the rally, whose launch nobody has processed.
        expect(await roster()).toBeNull();
        state.now = new Date(sent.json().marches[0].arrivesAt);

        expect((await marchOf(rival)).result).toEqual({ outcome: "no-target" });

        expect(await roster()).toEqual(idsOf(leader, joiner));
        expect((await marchOf(leader)).result?.outcome).toBe("fought");
    });
});

describe("a race with the launch", () => {
    it("gives a settle the roster that is saved while it reads the rally", async () => {
        const { leader, joiner, rallyId, launchAt } = await rallyOnBase();
        state.now = launchAt;

        const [rally] = await transaction(state, (repositories) => {
            const rallies: RallyRepository = Object.create(repositories.rallies);
            rallies.findByIds = async (ids) => {
                const read = await repositories.rallies.findByIds(ids);
                // Launched after the first read, and off the list before the guard looks there.
                await worker().processDue();
                return read;
            };
            const guard = new ArrivalGuard(ARRIVAL_KINDS, repositories, () => endOf(launchAt));
            return guard.guard({ ...repositories, rallies }).rallies.findByIds([rallyId]);
        });

        expect(rally.roster?.toSorted()).toEqual(idsOf(leader, joiner));
    });

    it("takes no join that waited for it", async () => {
        const { founder, leader, joiner, rallyId, launchAt } = await rallyOnBase();
        const slow = await server(-1000);
        state.now = launchAt;

        // The launch gets the leader's lock first.
        const [, joined] = await inBaseLockOrder<{ json(): { error?: string } }>(
            state.database,
            leader.id,
            [
                async () => {
                    expect(await worker().processDue()).toMatchObject({ applied: 1 });
                    return { json: () => ({}) };
                },
                async () => joinRally(founder, rallyId, 5, slow),
            ]
        );

        expect(joined.json().error).toBe("RALLY_NOT_GATHERING");
        expect(await roster()).toEqual(idsOf(leader, joiner));
        expect((await founder.view()).units).toEqual({ "unit-a": 10 });
    });

    it("lets a rally go on for everybody once a clock ahead has launched it", async () => {
        const { target, founder, leader, joiner, rallyId, launchAt, arrivesAt } =
            await rallyOnBase();
        state.now = addMilliseconds(launchAt, -3000);
        const ahead = await server(4000);
        await target.save(ahead);
        expect(await roster()).toEqual(idsOf(leader, joiner));

        // By this server's clock it still gathers.
        expect((await recall(joiner, rallyId)).json().error).toBe("MARCH_NOT_RECALLABLE");
        expect((await joinRally(founder, rallyId)).json().error).toBe("RALLY_NOT_GATHERING");
        for (const owner of [joiner, leader]) {
            expect((await owner.post("/leave")).statusCode).toBe(200);
        }
        const stints = await state.database.select().from(schema.allianceMemberships);
        const ended = stints.filter(({ leftAt }) => leftAt !== null);
        // Dated after the launch, as the roster has them.
        expect(ended).toHaveLength(2);
        expect(ended.every(({ leftAt }) => leftAt! >= launchAt)).toBe(true);
        state.now = arrivesAt;
        expect(await typesOf(target)).toEqual(["base.attacked"]);
    });

    it("counts a leader's recall from the launch that a clock ahead has processed", async () => {
        const { target, leader, joiner, rallyId, launchAt, arrivesAt } = await rallyOnBase();
        state.now = addMilliseconds(launchAt, -3000);
        await target.save(await server(4000));

        const recalled = await recall(leader, rallyId);
        expect(recalled.statusCode, recalled.body).toBe(200);
        // The answer has it as of the launch, up to which the base is saved.
        expect(recalled.json().marches[0]).toMatchObject({ result: { outcome: "recalled" } });

        expect((await state.database.select().from(schema.rallies))[0].recalledAt).toEqual(
            launchAt
        );
        state.now = addSeconds(arrivesAt, 60);
        await expectHomeWhole(leader);
        await expectHomeWhole(joiner);
        expect(await target.inbox()).toEqual([]);
    });

    it("launches first when it falls due in the middle of the leader's recall", async () => {
        const target = await player({ at: [0, 0] });
        const leader = await player({ at: [6, 0] });
        await allianceOf(leader);
        // How often the clock is read before the launch: one more time in each round.
        let readsBefore = 0;
        const ticking = await createApp({
            databaseUrl: state.databaseUrl,
            authSecret: "test",
            contentPackDir: packDir,
            clock: { now: () => addMilliseconds(state.now, readsBefore-- > 0 ? -1 : 0) },
        });
        onTestFinished(() => ticking.close());

        for (let reads = 0, before = false; !before; reads++) {
            const { id } = await leader.rally(target, 5);
            state.now = addSeconds(state.now, RALLY_WAIT_SECONDS);
            readsBefore = reads;

            const recalled = await recall(leader, id, ticking);

            expect(recalled.statusCode, recalled.body).toBe(200);
            const rallies = await state.database.select().from(schema.rallies);
            const { launched, launchAt, recalledAt } = rallies.find((row) => row.id === id)!;
            before = recalledAt! < launchAt;
            // Called off before the launch, or back after it: never in between.
            expect(launched, `the launch after ${reads} reads`).toBe(before ? null : true);
        }
    });

    it("takes no joiner that a clock ahead has saved past the launch", async () => {
        const { founder, leader, joiner, rallyId, launchAt } = await rallyOnBase();
        state.now = addMilliseconds(launchAt, -2000);
        await founder.save(await server(4000));
        expect(await roster()).toBeNull();

        // The launch comes before the founder does, so it is processed first.
        expect((await joinRally(founder, rallyId)).json().error).toBe("RALLY_NOT_GATHERING");
        expect(await roster()).toEqual(idsOf(leader, joiner));
    });
});

/** What a maintenance pass deletes. */
async function prune() {
    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.statusCode, pruned.body).toBe(200);
    return pruned.json<{ memberships: number; spawnArrivals: number }>();
}

it("prunes a rally on a spawn that was called off, once another came after it", async () => {
    const { leader, rallyId, arrivesAt } = await rallyOn({ spawnId: "spawn-1" });
    expect((await recall(leader, rallyId)).statusCode).toBe(200);
    state.now = addSeconds(state.now, 40);
    const again = await leader.call("POST", "/rallies", {
        spawnId: "spawn-1",
        waitSeconds: RALLY_WAIT_SECONDS,
        army: { "unit-a": 5 },
    });
    expect(again.statusCode, again.body).toBe(201);
    const second = again.json<{ marches: Array<{ rallyId: string }> }>().marches.at(-1)!;
    expect((await recall(leader, second.rallyId)).statusCode).toBe(200);
    state.now = addSeconds(arrivesAt, 3600);

    expect(await prune()).toMatchObject({ spawnArrivals: 1 });
    expect(await state.database.select().from(schema.rallies)).toMatchObject([
        { id: second.rallyId },
    ]);
});

it("keeps the alliance history until the launch is processed, and no longer", async () => {
    const { leader, joiner, launchAt } = await rallyOn({ spawnId: "spawn-1" });
    state.now = launchAt;
    await failing().processDue();
    state.now = addMilliseconds(launchAt, 100);
    expect((await joiner.post("/leave")).statusCode).toBe(200);
    // It isn't tried again for long.
    const nextTry = (at: Date) =>
        state.database.execute(`update arrivals set retry_at = '${at.toISOString()}'`);
    await nextTry(addSeconds(launchAt, 7200));
    state.now = addSeconds(launchAt, 3600);
    expect(await prune()).toMatchObject({ memberships: 0 });

    await nextTry(state.now);
    expect(await worker().processDue()).toMatchObject({ applied: 1 });
    expect(await roster()).toEqual(idsOf(leader, joiner));
    expect(await prune()).toMatchObject({ memberships: 1 });
    // The rally is kept as the last at its spawn, and needs none of it.
    expect(await roster()).toEqual(idsOf(leader, joiner));
});

describe("a launch that can't be processed", () => {
    it.each(["after failing too often", "by an operator"])(
        "ends %s: everybody is home whole, and the target hears nothing",
        async (how) => {
            const { target, founder, leader, joiner, rallyId, launchAt, arrivesAt } =
                await rallyOnBase();
            const [{ id }] = await launches();
            state.now = launchAt;

            if (how === "by an operator") {
                const cancelled = await app.inject({
                    method: "POST",
                    url: `/admin/arrivals/${id}/cancel`,
                    headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
                });
                expect(cancelled.statusCode).toBeLessThan(300);
            } else {
                const broken = failing();
                for (let tries = 1; tries < MAX_TRIES; tries++) {
                    expect(await broken.processDue()).toMatchObject({ applied: 0, ended: [] });
                    for (const base of [target, leader, joiner]) {
                        expect((await base.call("GET", "")).statusCode).toBe(503);
                    }
                    expect((await founder.call("GET", "")).statusCode).toBe(200);
                    state.now = (await listed(state, id))!.retryAt!;
                }
                expect((await broken.processDue()).ended).toMatchObject([{ id }]);
            }

            expect(await waitingIds(state)).toEqual([]);
            expect(await endedArrivals(state)).toMatchObject([{ id, kind: "base-rally-launch" }]);
            expect(await state.database.select().from(schema.baseAttacks)).toEqual([]);
            expect((await target.view()).incoming).toEqual([]);
            state.now = addSeconds(arrivesAt, 1);
            const returned = {
                type: "rally.returned",
                at: launchAt.toISOString(),
                payload: { rallyId, leaderBaseId: leader.id, targetBaseId: target.id },
            };
            for (const owner of [leader, joiner]) {
                await expectHomeWhole(owner);
                const inbox = await owner.inbox();
                expect(inbox).toHaveLength(2);
                expect(inbox).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({ type: "march.recalled" }),
                        expect.objectContaining({
                            ...returned,
                            payload: expect.objectContaining(returned.payload),
                        }),
                    ])
                );
            }
            expect(await target.view()).toMatchObject({ units: { "unit-a": 1 }, incoming: [] });
            expect(await target.inbox()).toEqual([]);
        }
    );

    it("holds back who reaches the spawn after the rally, but neither others nor the map", async () => {
        const { founder, launchAt, arrivesAt } = await rallyOn({ spawnId: "spawn-1" });
        const rival = await player({ at: [12, 0] });
        state.now = addSeconds(launchAt, 10);
        const sent = await rival.call("POST", "/marches", {
            spawnId: "spawn-1",
            army: { "unit-a": 5 },
        });
        state.now = arrivesAt;
        await failing().processDue();
        const { mapWorldId } = (await founder.call("GET", "")).json();
        const map = await app.inject({
            url: `/map?worldId=${mapWorldId}`,
            headers: founder.headers,
        });
        // It may show the rally as on its way a moment longer.
        const { spawns } = map.json<{ spawns: Array<{ id: string; up: boolean }> }>();
        expect(spawns.find(({ id }) => id === "spawn-1")).toMatchObject({ up: true });
        // Not there yet, the rival needs nothing of the rally.
        expect((await rival.call("GET", "")).statusCode).toBe(200);

        state.now = new Date(sent.json().marches[0].arrivesAt);
        expect((await rival.call("GET", "")).json().error).toBe("ARRIVAL_PENDING");
        expect((await founder.call("GET", "")).statusCode).toBe(200);
    });
});

describe("beside a server from before launches were on the list", () => {
    it("lets that server start no rally and add no joiner", async () => {
        const { founder, rallyId } = await rallyOnBase();

        // What it runs for them.
        const starting = state.database.execute(`
            insert into rallies (id, world_id, alliance_id, target, leader_base_id, leader,
                started_at, launch_at, arrives_at)
            values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '{}', '${founder.id}',
                '{}', now(), now(), now())
        `);
        await expect(starting).rejects.toMatchObject({ cause: { code: "23502" } });
        const joining = state.database.execute(`
            insert into rally_joins (rally_id, base_id, march_id, deployment, started_at,
                reaches_leader_at)
            values ('${rallyId}', '${founder.id}', gen_random_uuid(), '{}', now(), now())
        `);
        await expect(joining).rejects.toMatchObject({ cause: { code: "23502" } });
    });

    it("launches without those that it called back, and leaves alone what it called off", async () => {
        const { target, leader, joiner, rallyId, launchAt, arrivesAt } = await rallyOnBase();
        const before = addSeconds(launchAt, -10).toISOString();
        // It dates the recall, and knows no list.
        await state.database.execute(`
            update rally_joins set recalled_at = '${before}' where rally_id = '${rallyId}'
        `);
        const second = await leader.rally(target, 5);
        await state.database.execute(`
            update rallies set recalled_at = '${before}' where id = '${second.id}'
        `);
        state.now = launchAt;

        expect(await worker().processDue()).toMatchObject({ applied: 2, failures: [] });

        const rallies = await state.database.select().from(schema.rallies);
        expect(new Map(rallies.map(({ id, launched }) => [id, launched]))).toEqual(
            new Map([
                [rallyId, true],
                [second.id, null],
            ])
        );
        state.now = arrivesAt;
        const [{ payload }, ...more] = await target.inbox();
        expect(payload).toMatchObject({ participantBaseIds: [leader.id] });
        expect(more).toEqual([]);
        await expectHomeWhole(joiner);
    });

    it("lets that server call nobody back from before a launch that is saved", async () => {
        const { target, launchAt } = await rallyOnBase();
        state.now = launchAt;
        await target.save();
        const before = addSeconds(launchAt, -1).toISOString();

        for (const table of ["rallies", "rally_joins"]) {
            const recalling = state.database.execute(
                `update ${table} set recalled_at = '${before}'`
            );
            await expect(recalling).rejects.toMatchObject({ cause: { code: "23514" } });
        }
    });

    it("migrates rallies on their way with who set out, but none that still gathers", async () => {
        const { target, leader, joiner, founder, rallyId, launchAt, arrivesAt } =
            await rallyOnBase();
        expect((await joinRally(founder, rallyId)).statusCode).toBe(201);
        expect((await recall(founder, rallyId)).statusCode).toBe(200);
        const other = await player({ at: [12, 0] });
        const third = await player({ at: [15, 0] });
        await allianceOf(other, third);
        const lost = await other.rally(target, 5);
        const cancelled = await third.rally(target, 5);
        expect((await recall(third, cancelled.id)).statusCode).toBe(200);
        state.now = addMilliseconds(launchAt, -1);
        expect((await joiner.post("/leave")).statusCode).toBe(200);
        expect((await other.post("/leader", { baseId: third.id })).statusCode).toBeLessThan(300);
        expect((await other.post("/leave")).statusCode).toBe(200);

        const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
        const files = await readdir(drizzle);
        const read = (name: string) =>
            readFile(
                join(
                    drizzle,
                    files.find((file) => file.endsWith(`_${name}.sql`))!
                ),
                "utf8"
            );
        const migration = await read("rally_launches_on_time");
        const migrate = () =>
            state.database.transaction((migrating) =>
                migrating.execute(`set local lock_timeout = '10s'; ${migration}`)
            );
        // As it was before.
        await state.database.execute(`
            alter table rallies drop column launch_id, drop column launched;
            alter table rally_joins drop column launched;
            delete from arrivals
        `);
        const moveLaunches = (at: string) =>
            state.database.execute(`update rallies set launch_at = ${at}`);

        await moveLaunches("now() - interval '1 second'");
        await expect(migrate()).rejects.toMatchObject({
            cause: { message: expect.stringContaining("wait until none gathers") },
        });
        await moveLaunches(`'${launchAt.toISOString()}'`);
        // Many requests read the stints and then the rallies: it waits for none of them there, or
        // the two would wait in a circle.
        await transaction(state, async ({ alliances }) => {
            await alliances.memberships([leader.id]);
            await migrate();
        });
        // The one after it puts their landings on the list.
        await state.database.execute(await read("rally_landings_on_time"));

        const rallies = await state.database.select().from(schema.rallies);
        expect(new Map(rallies.map(({ id, launched }) => [id, launched]))).toEqual(
            new Map([
                [rallyId, true],
                [lost.id, false],
                [cancelled.id, null],
            ])
        );
        const joins = await state.database.select().from(schema.rallyJoins);
        expect(joins.map(({ launched }) => launched)).toEqual([false, false]);
        state.now = addSeconds(arrivesAt, 600);
        const [{ payload }, ...more] = await target.inbox();
        expect(payload).toMatchObject({ participantBaseIds: [leader.id] });
        expect(more).toEqual([]);
        await expectHomeWhole(joiner);
        await expectHomeWhole(other);
    });
});
