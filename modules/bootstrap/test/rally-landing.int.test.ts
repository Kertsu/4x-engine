import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { ARRIVAL_KINDS, rallyLandingArrivals, type ArrivalKind } from "@4x-engine/application";
import { addMilliseconds, addSeconds, MAX_TRIES } from "@4x-engine/core";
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
import { createApp } from "./test-app.js";
import { expectSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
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

/** A worker that fails every landing of a rally. */
const failing = () =>
    worker([
        ...ARRIVAL_KINDS.filter((kind) => kind !== rallyLandingArrivals),
        { ...rallyLandingArrivals, apply: () => Promise.reject(new Error("told to fail")) },
    ]);

const recall = (owner: AttackPlayer, rallyId: string, on = app) =>
    owner.call("POST", `/rallies/${rallyId}/recall`, {}, on);

const attackRows = () => state.database.select().from(schema.baseAttacks);
const arrivalKinds = async () =>
    (await state.database.select().from(schema.arrivals)).map(({ kind }) => kind).toSorted();
const marchOf = async (owner: AttackPlayer) => (await owner.view()).marches[0];

/** A rally of two on a host who has an ally's troops at home, with the clock at the join. */
async function siege() {
    const host = await player({ at: [6, 0], units: 3, defends: true });
    const ally = await player({ at: [0, 0] });
    const leader = await player({ at: [12, 0] });
    const joiner = await player({ at: [15, 0] });
    await allianceOf(host, ally);
    await allianceOf(leader, joiner);
    const { arrivesAt: stationedAt, id: reinforcementId } = await ally.reinforce(host, 5);
    state.now = addSeconds(stationedAt, 10);
    const { id: rallyId, arrivesAt } = await leader.rally(host, 6);
    await joinRally(joiner, rallyId);
    const launchAt = addSeconds(state.now, RALLY_WAIT_SECONDS);
    return { host, ally, leader, joiner, rallyId, launchAt, arrivesAt, reinforcementId };
}

async function joinRally(joiner: AttackPlayer, rallyId: string, count = 5) {
    const army = { "unit-a": count };
    const joined = await joiner.call("POST", `/rallies/${rallyId}/join`, { army });
    expect(joined.statusCode, joined.body).toBe(201);
}

/** The same, once it has launched. */
async function underWay() {
    const bases = await siege();
    state.now = bases.launchAt;
    expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });
    return bases;
}

type Siege = Awaited<ReturnType<typeof siege>>;

/** Every side tells the same of the only fight, and what was taken is what the attackers have. */
async function sameForAll({ host, ally, leader, joiner, rallyId }: Siege) {
    const [attacked, ...more] = await host.inbox();
    expect(attacked).toMatchObject({ id: rallyId, type: "base.attacked" });
    expect(more).toEqual([]);
    const { result, lost, allyLosses } = attacked.payload;
    const shares = [await marchOf(leader), await marchOf(joiner)].map((march) => march.result!);
    for (const share of shares) {
        expect(share).toMatchObject({
            outcome: result.outcome,
            rounds: result.rounds,
            defenderLosses: result.defenderLosses,
        });
    }
    for (const [resourceId, amount] of Object.entries(lost)) {
        const taken = shares.map(({ loot }) => loot?.[resourceId] ?? 0);
        expect(taken[0] + taken[1]).toBe(amount);
    }
    const told = await ally.inbox();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
        type: "garrison.fought",
        at: attacked.at,
        payload: { attackId: rallyId, lost: allyLosses[ally.id], winner: result.winner },
    });
    return attacked;
}

/** Whether everybody in the rally has all troops at home again, and the target heard nothing. */
async function expectNoFight({ host, ally, leader, joiner }: Siege) {
    for (const owner of [leader, joiner]) {
        expect(await owner.view()).toMatchObject({
            units: { "unit-a": 10 },
            marches: [{ result: { outcome: "recalled" }, phase: "done" }],
        });
    }
    expect(await host.view()).toMatchObject({ units: { "unit-a": 3 }, incoming: [] });
    expect(await host.inbox()).toEqual([]);
    expect(await ally.inbox()).toEqual([]);
}

describe("a rally that lands on a base", () => {
    it("is saved for every side at once with nobody reading, however late", async () => {
        const bases = await underWay();
        const { host, ally, leader, joiner, rallyId, arrivesAt } = bases;
        const [{ kind, id }] = await state.database.select().from(schema.arrivals);
        expect({ kind, id }).toEqual({ kind: "rally-landing", id: rallyId });
        const rows = await state.database.select().from(schema.arrivalBases);
        expect(rows.map(({ baseId }) => baseId).toSorted()).toEqual(
            [host.id, leader.id, joiner.id].toSorted()
        );

        state.now = addSeconds(arrivesAt, 3600);
        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect(await attackRows()).toEqual([]);
        for (const base of [host, ally, leader, joiner]) {
            expect(await settledAt(state, base.id)).toEqual(arrivesAt);
        }
        const attacked = await sameForAll(bases);
        expect(attacked.at).toBe(arrivesAt.toISOString());
        expect(attacked.payload.result.rounds).toBeGreaterThan(0);
        // Each comes home by itself, with its own share.
        for (const owner of [leader, joiner]) {
            const [returned] = await owner.inbox();
            expect(returned).toMatchObject({
                type: "march.fought",
                payload: { rallyId, targetBaseId: host.id },
            });
        }
    });

    it.each(["host", "ally", "leader", "joiner"] as const)(
        "is landed by a request of the %s when the worker is late, after its launch",
        async (side) => {
            const bases = await siege();
            state.now = addSeconds(bases.arrivesAt, 600);

            await bases[side].view();

            expect(await waitingIds(state)).toEqual([]);
            await sameForAll(bases);
        }
    );

    it("meets a leader whose own rally didn't set out at that instant at home", async () => {
        const target = await player({ at: [0, 0] });
        const leader = await player({ at: [6, 0], defends: true });
        const raider = await player({ at: [12, 0] });
        await allianceOf(await player({ at: [3, 0] }), leader);
        await allianceOf(raider);
        const { arrivesAt } = await raider.rally(leader);
        state.now = addSeconds(arrivesAt, -RALLY_WAIT_SECONDS);
        await leader.rally(target);
        state.now = addMilliseconds(arrivesAt, -1);
        expect((await leader.post("/leave")).statusCode).toBe(200);
        state.now = arrivesAt;

        const attacked = (await leader.inbox()).find(({ type }) => type === "base.attacked")!;

        // A march that is home at the moment of a landing defends (attacking-bases.md).
        expect(attacked.payload.result.defenderLosses).toEqual({ "unit-a": 10 });
    });

    it("isn't on the list when its leader left before the launch", async () => {
        const { host, leader, joiner, launchAt } = await siege();
        state.now = addMilliseconds(launchAt, -1);
        expect((await leader.post("/leader", { baseId: joiner.id })).statusCode).toBe(200);
        expect((await leader.post("/leave")).statusCode).toBe(200);
        state.now = launchAt;

        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect(await waitingIds(state)).toEqual([]);
        expect(await attackRows()).toEqual([]);
        expect((await host.view()).incoming).toEqual([]);
    });
});

describe("called back", () => {
    it.each(["before its launch", "on its way"])(
        "%s, it is off the list and the target never hears of it",
        async (when) => {
            const bases = await (when === "on its way" ? underWay() : siege());
            state.now = addSeconds(state.now, 20);

            expect((await recall(bases.leader, bases.rallyId)).statusCode).toBe(200);

            expect(await waitingIds(state)).toEqual([]);
            expect(await attackRows()).toEqual([]);
            state.now = addSeconds(bases.arrivesAt, 600);
            await expectNoFight(bases);
        }
    );

    it.each(["the recall", "the landing"])(
        "while it lands, it comes wholly before or after it: %s first",
        async (first) => {
            const bases = await underWay();
            const { host, leader, rallyId, arrivesAt } = bases;
            const ahead = await server(1_000);
            state.now = addMilliseconds(arrivesAt, -1);
            const waitForLocks = (count: number) =>
                expectSessions(
                    state.database,
                    `wait_event_type = 'Lock' and query like '%from "bases"%for update%'`,
                    count
                );
            const steps = {
                "the recall": async () => recall(leader, rallyId),
                "the landing": async () => host.call("GET", "", undefined, ahead),
            };
            const order =
                first === "the recall"
                    ? (["the recall", "the landing"] as const)
                    : (["the landing", "the recall"] as const);

            const running = await state.database.transaction(async (holder) => {
                // Whoever comes first waits for it with all bases before it locked, and the other
                // behind.
                await holder.execute(`select from bases where id = '${host.id}' for update`);
                const started = [];
                for (const [index, step] of order.entries()) {
                    started.push(steps[step]());
                    await waitForLocks(index + 1);
                }
                return started;
            });

            const answers = await Promise.all(running);
            const codes = new Map(order.map((step, index) => [step, answers[index].statusCode]));
            expect(codes.get("the landing")).toBe(200);
            expect(codes.get("the recall")).toBe(first === "the recall" ? 200 : 409);
            expect(await waitingIds(state)).toEqual([]);
            state.now = addSeconds(arrivesAt, 600);
            await (first === "the recall" ? expectNoFight(bases) : sameForAll(bases));
        }
    );
});

/** How far a server's clock is behind the one that has saved something before it. */
const BEHIND_MS = 2_000;

describe("with servers whose clocks differ", () => {
    it.each(["leader", "joiner", "host", "ally"] as const)(
        "ends alike for everybody when the target acts after the %s was saved past it",
        async (saved) => {
            const bases = await underWay();
            const behind = await server(-BEHIND_MS);
            state.now = addMilliseconds(bases.arrivesAt, 1);
            expect((await bases[saved].save()).statusCode).toBe(200);

            // By this clock the rally is still on its way, and its units leave the wall in time.
            const away = { army: {}, defends: false };
            const moved = await bases.host.call("PUT", "/formations/0", away, behind);
            expect(moved.statusCode, moved.body).toBe(200);

            state.now = addSeconds(bases.arrivesAt, 600);
            await sameForAll(bases);
        }
    );

    it("tells an ally stationed there how it ended, also after a recall that comes too late", async () => {
        const bases = await underWay();
        const behind = await server(-BEHIND_MS);
        state.now = addMilliseconds(bases.arrivesAt, 1);
        expect((await bases.ally.save()).statusCode).toBe(200);

        expect((await recall(bases.leader, bases.rallyId, behind)).json().error).toBe(
            "MARCH_NOT_RECALLABLE"
        );
        // It joins the target's alliance by a clock that hasn't reached the landing.
        const { alliance } = (await bases.host.get()).json<{ alliance: { id: string } }>();
        expect((await bases.joiner.post("/leave")).statusCode).toBe(200);
        expect((await bases.leader.post("/leave")).statusCode).toBe(200);
        expect((await bases.leader.post("/request", { allianceId: alliance.id })).statusCode).toBe(
            200
        );
        const approved = { baseId: bases.leader.id };
        const answer = await bases.host.send("POST", "/approve", approved, behind);
        expect(answer.statusCode, answer.body).toBe(200);

        state.now = addSeconds(bases.arrivesAt, 600);
        await sameForAll(bases);
    });
});

describe("a landing that can't be processed", () => {
    it.each(["after failing too often", "by an operator"])(
        "ends %s: everybody walks home whole, and the target hears nothing",
        async (how) => {
            const bases = await underWay();
            const { host, ally, leader, joiner, rallyId: id, arrivesAt } = bases;
            state.now = arrivesAt;

            if (how === "by an operator") {
                const cancelled = await app.inject({
                    method: "POST",
                    url: `/admin/arrivals/${id}/cancel`,
                    headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
                });
                expect(cancelled.statusCode).toBeLessThan(300);
            } else {
                // Each on a server of its own: one that spent long on failing tries waits longer.
                for (let tries = 1; tries < MAX_TRIES; tries++) {
                    expect(await failing().processDue()).toMatchObject({ applied: 0, ended: [] });
                    for (const base of [host, ally, leader, joiner]) {
                        expect((await base.call("GET", "")).statusCode).toBe(503);
                    }
                    state.now = (await listed(state, id))!.retryAt!;
                }
                expect((await failing().processDue()).ended).toMatchObject([{ id }]);
            }

            expect(await waitingIds(state)).toEqual([]);
            expect(await attackRows()).toEqual([]);
            expect(await endedArrivals(state)).toMatchObject([{ id, kind: "rally-landing" }]);
            // They are as far from home as after a fight.
            const { returnsAt } = await marchOf(joiner);
            expect(new Date(returnsAt) > arrivesAt).toBe(true);
            state.now = addSeconds(arrivesAt, 600);
            for (const owner of [leader, joiner]) {
                const inbox = await owner.inbox();
                expect(inbox.map(({ type }) => type)).toEqual(["march.recalled", "rally.returned"]);
                expect(inbox[0].at).toBe((await marchOf(owner)).returnsAt);
                expect(inbox[1]).toMatchObject({
                    at: arrivesAt.toISOString(),
                    payload: { rallyId: id, leaderBaseId: leader.id, targetBaseId: host.id },
                });
            }
            await expectNoFight(bases);
        }
    );

    it("counts a failed try also while the requests of its players queue for the next", async () => {
        const { arrivesAt } = await underWay();
        // A note of a failure takes the kind's pause first. It comes a little late here, as on a
        // server whose connections are all taken by those requests.
        await state.database.execute(
            "insert into arrival_pauses values ('rally-landing', '2000-01-01', '2000-01-01')"
        );
        const over = new AbortController();
        const holding = (async () => {
            while (!over.signal.aborted) {
                await state.database.execute(
                    "select pg_sleep(0.1) from (select from arrival_pauses for update) as pause"
                );
            }
        })();
        const requests = 6;
        let tries = 0;
        const broken: ArrivalKind = {
            ...rallyLandingArrivals,
            apply: async () => {
                tries++;
                await setTimeout(300);
                throw new Error("told to fail");
            },
        };
        const kinds = [...ARRIVAL_KINDS.filter((kind) => kind !== rallyLandingArrivals), broken];
        state.now = arrivesAt;

        await Promise.all(Array.from({ length: requests }, () => worker(kinds).processDue()));
        over.abort();
        await holding;

        // The clock stands still, so nobody tries it again once the first has failed.
        expect(tries).toBe(1);
    });
});

/** What the database holds of a result saved by a server from before landings were on the list. */
const fought = {
    outcome: "fought",
    winner: "attacker",
    rounds: 1,
    defenderLosses: { "unit-a": 3 },
    loot: { beta: 30 },
};

describe("beside a server from before landings were on the list", () => {
    it("lets that server start no rally on a base", async () => {
        const { host, leader, rallyId } = await siege();

        // What it runs to start one, after the rally's own row.
        const starting = state.database.execute(`
            delete from base_attacks;
            insert into base_attacks (march_id, rally_id, defender_base_id, attacker_base_id,
                arrives_at)
            values ('${rallyId}', '${rallyId}', '${host.id}', '${leader.id}', now())
        `);

        await expect(starting).rejects.toMatchObject({ cause: { code: "23502" } });
    });

    it.each(["before its launch", "on its way"])(
        "leaves a rally alone that it called back %s, and prunes what is left of it",
        async (when) => {
            const bases = await (when === "on its way" ? underWay() : siege());
            const { leader, rallyId, launchAt, arrivesAt } = bases;
            const recalledAt = addSeconds(launchAt, when === "on its way" ? 5 : -5);
            // It dates the recall, and of the list it only knows the launch.
            await state.database.execute(`
                update rallies set recalled_at = '${recalledAt.toISOString()}';
                delete from arrivals where detail_id = '${rallyId}' and id <> '${rallyId}'
            `);
            // Everyone in it is home as far as they know, but its landing may still be on the list.
            state.now = addSeconds(launchAt, 6);
            for (const owner of [leader, bases.joiner]) {
                expect((await owner.save()).statusCode).toBe(200);
            }
            const applied = when === "on its way" ? 1 : 0;
            const pruneNow = () =>
                transaction(state, ({ rallies }) => rallies.pruneOnBases(addSeconds(arrivesAt, 1)));
            if (applied > 0) {
                expect(await pruneNow()).toBe(0);
            }
            state.now = arrivesAt;

            expect(await worker().processDue()).toMatchObject({ applied, failures: [] });

            state.now = addSeconds(arrivesAt, 600);
            await expectNoFight(bases);
            expect(await waitingIds(state)).toEqual([]);
            const pruned = await app.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            });
            expect(pruned.json()).toMatchObject({ baseAttacks: 1 });
            expect(await attackRows()).toEqual([]);
            expect(await state.database.select().from(schema.rallies)).toEqual([]);
        }
    );

    it("gives the others the result of one that it landed for the target alone", async () => {
        const { host, ally, leader, joiner, rallyId, arrivesAt, reinforcementId } =
            await underWay();
        // With another arrival of that very instant.
        const shares = Object.fromEntries(
            [leader, joiner].map(({ id }, index) => [
                id,
                { attackerLosses: { "unit-a": index }, loot: { beta: 10 + 10 * index } },
            ])
        );
        const defence = {
            attackId: rallyId,
            attackerBaseId: leader.id,
            at: arrivesAt.toISOString(),
            winner: "attacker",
            lost: { "unit-a": 2 },
        };
        await state.database.execute(`
            update base_attacks set result = '${JSON.stringify({ ...fought, attackerResults: shares })}';
            update reinforcements set defences = '${JSON.stringify([defence])}'
        `);
        state.now = arrivesAt;

        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect((await marchOf(leader)).result).toMatchObject({ loot: { beta: 10 } });
        expect((await marchOf(joiner)).result).toMatchObject({ loot: { beta: 20 } });
        expect(await host.inbox()).toEqual([]);
        const told = await ally.inbox();
        expect(told.map(({ payload }) => payload)).toMatchObject([
            { attackId: rallyId, reinforcementId, lost: { "unit-a": 2 } },
        ]);
        expect(await attackRows()).toEqual([]);
    });
});

/** Makes the tables as they were before it, with nothing of it on the list. */
const undo = () =>
    state.database.execute(`
        alter table base_attacks drop constraint base_attacks_deployment;
        alter table base_attacks alter column scheduled drop not null;
        update base_attacks set scheduled = null where rally_id is not null;
        alter table base_attacks add constraint base_attacks_deployment
            check ((rally_id is null) = (scheduled is not null));
        delete from arrivals where kind = 'rally-landing';
        update arrivals set kind = 'rally-launch' where kind = 'base-rally-launch'
    `);
const migrate = async () => {
    const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
    const file = (await readdir(drizzle)).find((name) =>
        name.endsWith("_rally_landings_on_time.sql")
    )!;
    const migration = await readFile(join(drizzle, file), "utf8");
    await state.database.transaction((migrating) => migrating.execute(migration));
};

describe("the migration", () => {
    it("goes on with a rally that gathers, and gives its launch the new kind", async () => {
        const bases = await siege();
        const spawnLeader = await player({ at: [20, 0] });
        await allianceOf(spawnLeader);
        const waitSeconds = RALLY_WAIT_SECONDS;
        const onSpawn = { spawnId: "spawn-1", waitSeconds, army: { "unit-a": 1 } };
        expect((await spawnLeader.call("POST", "/rallies", onSpawn)).statusCode).toBe(201);
        await undo();

        await migrate();

        expect(await arrivalKinds()).toEqual(["base-rally-launch", "rally-launch"]);
        state.now = addSeconds(bases.arrivesAt, 1);
        expect(await worker().processDue()).toMatchObject({ applied: 3, failures: [] });
        await sameForAll(bases);
    });

    it.each(["on its way", "landed with nobody saved"])(
        "puts one %s on the list, which lands it for everybody",
        async (when) => {
            const bases = await underWay();
            await undo();
            if (when !== "on its way") {
                state.now = addSeconds(bases.arrivesAt, 3600);
            }

            await migrate();

            expect(await waitingIds(state)).toEqual([bases.rallyId]);
            state.now = addSeconds(bases.arrivesAt, 3600);
            await sameForAll(bases);
        }
    );

    it("gives a joiner that wasn't saved since the result that the target has, and no other", async () => {
        const bases = await underWay();
        const { host, ally, leader, joiner, rallyId, arrivesAt } = bases;
        state.now = addMilliseconds(arrivesAt, -1);
        const before = await joiner.view();
        state.now = addSeconds(arrivesAt, 600);
        await host.save();
        const attacked = await sameForAll(bases);
        const share = (await marchOf(joiner)).result!;
        const spent = await leader.view();
        // The joiner and the ally as they were before it, which an old server leaves for later.
        const leaderShare = (await marchOf(leader)).result!;
        const attackerResults = Object.fromEntries(
            [
                { owner: leader, result: leaderShare },
                { owner: joiner, result: share },
            ].map(({ owner, result }) => [owner.id, result])
        );
        const earlier = addMilliseconds(arrivesAt, -1).toISOString();
        await state.database.execute(`
            insert into base_attacks (march_id, rally_id, defender_base_id, attacker_base_id,
                arrives_at, scheduled, result)
            values ('${rallyId}', '${rallyId}', '${host.id}', '${leader.id}',
                '${arrivesAt.toISOString()}', true,
                '${JSON.stringify({ ...attacked.payload.result, attackerResults })}');
            update marches set result = null, returned = false, rally_participant_base_ids = null
                where base_id = '${joiner.id}';
            update bases set resources_at = '${earlier}', units = '${JSON.stringify(before.units)}'
                where id = '${joiner.id}';
            update bases set resources_at = '${earlier}' where id = '${ally.id}';
            delete from reports where base_id in ('${joiner.id}', '${ally.id}')
        `);
        await undo();

        await migrate();

        expect(await waitingIds(state)).toEqual([rallyId]);
        expect((await marchOf(joiner)).result).toEqual(share);
        await sameForAll(bases);
        expect(await leader.view()).toMatchObject({ units: spent.units });
    });

    it("leaves out rallies that are over, called back or never set out", async () => {
        const bases = await underWay();
        const { leader, joiner, host, arrivesAt, rallyId } = bases;
        const calledOff = await leader.rally(host, 1);
        expect((await recall(leader, calledOff.id)).statusCode).toBe(200);
        const calledBack = await leader.rally(host, 1);
        state.now = addSeconds(state.now, RALLY_WAIT_SECONDS);
        // The request launches it first.
        expect((await recall(leader, calledBack.id)).statusCode).toBe(200);
        state.now = addSeconds(arrivesAt, 600);
        await sameForAll(bases);
        const row = (id: string, result: string) => `
            insert into base_attacks (march_id, rally_id, defender_base_id, attacker_base_id,
                arrives_at, scheduled, result)
            values ('${id}', '${id}', '${host.id}', '${leader.id}',
                '${arrivesAt.toISOString()}', true, ${result})
        `;
        await state.database.execute(row(rallyId, `'${JSON.stringify(fought)}'`));
        await state.database.execute(row(calledOff.id, "null"));
        await state.database.execute(row(calledBack.id, "null"));
        await undo();

        await migrate();

        expect(await waitingIds(state)).toEqual([]);
        expect(await attackRows()).toEqual([]);
        await sameForAll(bases);
        expect((await joiner.view()).marches).toHaveLength(1);
    });
});
