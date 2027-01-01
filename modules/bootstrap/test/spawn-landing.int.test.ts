import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    ARRIVAL_KINDS,
    spawnMarchArrivals,
    spawnRallyLandingArrivals,
    type ArrivalKind,
} from "@4x-engine/application";
import { addMilliseconds, addSeconds, MAX_TRIES, type ContentPack } from "@4x-engine/core";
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
import { expectSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** 2 units of `unit-a` at (10, 10), which 5 beat, back 300 seconds after a win. */
const SPAWN = "spawn-1";
const RESPAWN_SECONDS = 300;

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    packDir = await attackPack();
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

const worker = (kinds: ReadonlyArray<ArrivalKind> = ARRIVAL_KINDS, pack?: ContentPack) =>
    startWorker(state, kinds, { pack: pack ?? loadContentPack(packDir) });

const failing = (broken: ArrivalKind) =>
    worker([
        ...ARRIVAL_KINDS.filter((kind) => kind !== broken),
        { ...broken, apply: () => Promise.reject(new Error("told to fail")) },
    ]);

/** A base with 10 units, `right` and `below` so many tiles from the spawn. */
const hunter = ([right, below]: [right: number, below: number]) =>
    attackPlayer(app, state, { at: [10 + right, below - 30] });

async function hunt(owner: AttackPlayer, on = app, units = 5) {
    const sent = await owner.call(
        "POST",
        "/marches",
        { spawnId: SPAWN, army: { "unit-a": units } },
        on
    );
    expect(sent.statusCode, sent.body).toBe(201);
    const { id, startedAt, arrivesAt, returnsAt } = sent
        .json<{ marches: Array<Record<string, string>> }>()
        .marches.at(-1)!;
    return {
        id,
        startedAt: new Date(startedAt),
        arrivesAt: new Date(arrivesAt),
        returnsAt: new Date(returnsAt),
    };
}

/** The base's marches as they are saved, first sent first. */
const saved = async (owner: AttackPlayer) =>
    (await state.database.select().from(schema.marches).orderBy(schema.marches.startedAt)).filter(
        ({ baseId }) => baseId === owner.id
    );
const outcomeOf = async (owner: AttackPlayer) => (await owner.view()).marches.at(-1)!.result;
const points = () => state.database.select().from(schema.mapPoints);

async function onMap(viewer: AttackPlayer) {
    const [world] = await state.database.select().from(schema.worlds);
    const map = await app.inject({ url: `/map?worldId=${world.id}`, headers: viewer.headers });
    const { spawns } = map.json<{
        spawns: Array<{ id: string; up: boolean; respawnsAt: string | null }>;
    }>();
    const { up, respawnsAt } = spawns.find(({ id }) => id === SPAWN)!;
    return { up, respawnsAt };
}

const cancel = (id: string) =>
    app.inject({
        method: "POST",
        url: `/admin/arrivals/${id}/cancel`,
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
    });

/** A rally of two on the spawn, 5 units each, of which nobody has processed the launch. */
async function rally() {
    const [leader, joiner] = [await hunter([6, 0]), await hunter([6, 3])];
    await allianceOf(leader, joiner);
    const started = await leader.call("POST", "/rallies", {
        spawnId: SPAWN,
        waitSeconds: RALLY_WAIT_SECONDS,
        army: { "unit-a": 5 },
    });
    expect(started.statusCode, started.body).toBe(201);
    const [march] = started.json<{ marches: Array<Record<string, string>> }>().marches;
    const joined = await joiner.call("POST", `/rallies/${march.rallyId}/join`, {
        army: { "unit-a": 5 },
    });
    expect(joined.statusCode, joined.body).toBe(201);
    return {
        leader,
        joiner,
        rallyId: march.rallyId,
        launchAt: new Date(march.launchAt),
        arrivesAt: new Date(march.arrivesAt),
    };
}

describe("a march that reaches a spawn", () => {
    it("fights once, on time, with nobody reading, and is paid when it is home", async () => {
        const owner = await hunter([6, 0]);
        const { id, arrivesAt, returnsAt } = await hunt(owner);
        expect(await waitingIds(state)).toEqual([id]);
        state.now = addMilliseconds(arrivesAt, -1);
        expect(await worker().processDue()).toMatchObject({ applied: 0 });

        state.now = addSeconds(arrivesAt, 30);
        // The map waits for nobody.
        expect(await onMap(owner)).toEqual({ up: true, respawnsAt: null });
        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        const backAt = addSeconds(arrivesAt, RESPAWN_SECONDS);
        expect(await points()).toMatchObject([
            { pointId: `spawn:${SPAWN}`, asOf: arrivesAt, backAt },
        ]);
        expect(await onMap(owner)).toEqual({ up: false, respawnsAt: backAt.toISOString() });
        expect(await settledAt(state, owner.id)).toEqual(arrivesAt);
        const [march] = await saved(owner);
        expect(march).toMatchObject({ result: { winner: "attacker" }, returnsAt, returned: false });
        expect(await owner.inbox()).toEqual([]);

        state.now = returnsAt;
        expect(await owner.inbox()).toMatchObject([
            { type: "march.fought", at: returnsAt.toISOString(), payload: { marchId: id } },
        ]);
        state.now = backAt;
        expect(await onMap(owner)).toEqual({ up: true, respawnsAt: null });
    });

    it.each(["the worker", "the first", "the second"])(
        "finds nothing when another one was there before it, whoever looks first: %s",
        async (by) => {
            const [near, far] = [await hunter([5, 0]), await hunter([8, 0])];
            const later = await hunt(far);
            const earlier = await hunt(near);
            expect(earlier.arrivesAt < later.arrivesAt).toBe(true);
            state.now = addSeconds(later.arrivesAt, 600);

            if (by === "the worker") {
                expect(await worker().processDue()).toMatchObject({ applied: 2 });
            } else {
                await (by === "the first" ? near : far).view();
            }

            expect(await outcomeOf(near)).toMatchObject({ outcome: "fought", winner: "attacker" });
            expect(await outcomeOf(far)).toEqual({ outcome: "no-target" });
            expect((await far.view()).units).toEqual({ "unit-a": 10 });
        }
    );

    it("goes by the march's id when two are there at the same instant", async () => {
        const [right, below] = [await hunter([6, 0]), await hunter([0, 6])];
        const sent = [
            { owner: right, ...(await hunt(right)) },
            { owner: below, ...(await hunt(below)) },
        ].toSorted((one, other) => (one.id < other.id ? -1 : 1));
        expect(sent[0].arrivesAt).toEqual(sent[1].arrivesAt);
        state.now = sent[0].arrivesAt;

        await sent[1].owner.view();

        expect(await outcomeOf(sent[0].owner)).toMatchObject({ outcome: "fought" });
        expect(await outcomeOf(sent[1].owner)).toEqual({ outcome: "no-target" });
    });

    it("fights again exactly when the spawn is back, and not a moment sooner", async () => {
        const [first, early, exact] = [
            await hunter([6, 0]),
            await hunter([0, 6]),
            await hunter([-6, 0]),
        ];
        const { arrivesAt } = await hunt(first);
        const back = addSeconds(arrivesAt, RESPAWN_SECONDS);
        const walkOf = async (owner: AttackPlayer) => {
            const { id, startedAt, arrivesAt: there } = await hunt(owner);
            await owner.recallMarch(id);
            return there.getTime() - startedAt.getTime();
        };
        const [earlyWalk, exactWalk] = [await walkOf(early), await walkOf(exact)];
        state.now = addMilliseconds(back, -exactWalk);
        expect((await hunt(exact)).arrivesAt).toEqual(back);
        state.now = addMilliseconds(back, -earlyWalk - 1);
        expect((await hunt(early)).arrivesAt).toEqual(addMilliseconds(back, -1));

        state.now = back;
        await exact.view();

        expect(await outcomeOf(early)).toEqual({ outcome: "no-target" });
        expect(await outcomeOf(exact)).toMatchObject({ outcome: "fought" });
        expect(await points()).toMatchObject([{ asOf: back }]);
    });

    it("comes after what reached its base before, also when nobody processed that", async () => {
        const owner = await hunter([6, 0]);
        const raider = await hunter([8, 0]);
        // It takes loot before the hunt is over.
        const attack = await raider.attack(owner);
        state.now = addSeconds(attack.arrivesAt, -5);
        const { arrivesAt } = await hunt(owner);
        state.now = addSeconds(arrivesAt, 1);
        const order: Array<string> = [];
        const noting = ARRIVAL_KINDS.map((kind): ArrivalKind => ({
            ...kind,
            apply: (context) => {
                order.push(context.arrival.id);
                return kind.apply(context);
            },
        }));

        expect(await worker(noting).processDue()).toMatchObject({ applied: 2 });

        const [{ id }] = await saved(owner);
        expect(order).toEqual([attack.id, id]);
    });
});

describe("a pack that changes under way", () => {
    it("finds nothing at a spawn that isn't in it any more", async () => {
        const owner = await hunter([6, 0]);
        const { arrivesAt } = await hunt(owner);
        state.now = arrivesAt;
        const pack = loadContentPack(packDir);

        await worker(ARRIVAL_KINDS, { ...pack, map: { ...pack.map, spawns: [] } }).processDue();

        expect(await outcomeOf(owner)).toEqual({ outcome: "no-target" });
        expect(await points()).toEqual([]);
    });

    it("keeps what happened, and when the spawn is back", async () => {
        const [owner, rival] = [await hunter([6, 0]), await hunter([0, 6])];
        const { arrivesAt } = await hunt(owner);
        state.now = arrivesAt;
        await worker().processDue();
        const { map, ...pack } = loadContentPack(packDir);
        const spawns = map.spawns.map((spawn) => ({ ...spawn, level: 3, respawnSeconds: 1 }));
        await hunt(rival);
        state.now = addSeconds(arrivesAt, 200);

        await worker(ARRIVAL_KINDS, { ...pack, map: { ...map, spawns } }).processDue();

        expect(await outcomeOf(owner)).toMatchObject({ outcome: "fought", winner: "attacker" });
        expect(await outcomeOf(rival)).toEqual({ outcome: "no-target" });
        expect(await points()).toMatchObject([{ backAt: addSeconds(arrivesAt, RESPAWN_SECONDS) }]);
    });
});

/** How many arrivals the worker applied. */
const landing = async () => (await worker().processDue()).applied;

describe("a recall of a march to a spawn", () => {
    it("takes it off the list until it is there, and is refused from then on", async () => {
        const [owner, rival] = [await hunter([6, 0]), await hunter([8, 0])];
        const { id, arrivesAt, startedAt } = await hunt(owner);
        const next = await hunt(rival);
        state.now = addMilliseconds(arrivesAt, -1);
        expect((await owner.recallMarch(id)).statusCode).toBe(200);
        expect(await waitingIds(state)).toEqual([next.id]);
        state.now = next.arrivesAt;
        expect(await outcomeOf(owner)).toEqual({ outcome: "recalled" });
        expect(await outcomeOf(rival)).toMatchObject({ outcome: "fought" });
        state.now = addMilliseconds(arrivesAt, arrivesAt.getTime() - startedAt.getTime());
        expect((await owner.view()).units).toEqual({ "unit-a": 10 });

        for (const lateMs of [0, 1000]) {
            const again = await hunt(owner);
            state.now = addMilliseconds(again.arrivesAt, lateMs);
            const refused = await owner.recallMarch(again.id);
            expect(refused.json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
            state.now = again.returnsAt;
        }
    });

    it("is refused by a clock 5 seconds behind once another server has landed it", async () => {
        const [owner, rival] = [await hunter([6, 0]), await hunter([8, 0])];
        const { id, arrivesAt } = await hunt(owner);
        const next = await hunt(rival);
        const ahead = await server(5000);
        state.now = addSeconds(arrivesAt, -4);
        // Its own clock says that the march is there.
        await owner.view(ahead);

        const refused = await owner.recallMarch(id);

        expect(refused.json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
        state.now = next.arrivesAt;
        expect(await outcomeOf(owner)).toMatchObject({ outcome: "fought", winner: "attacker" });
        expect(await outcomeOf(rival)).toEqual({ outcome: "no-target" });
    });

    it.each(["the recall", "the landing"])(
        "comes wholly before or after it: %s first",
        async (which) => {
            const owner = await hunter([6, 0]);
            const { id, arrivesAt } = await hunt(owner);
            state.now = arrivesAt;
            const behind = await server(-5000);
            const recalling = async () => (await owner.recallMarch(id, behind)).statusCode;

            const order = which === "the recall" ? [recalling, landing] : [landing, recalling];
            const answers = await inBaseLockOrder<number>(state.database, owner.id, order);

            const isRecalled = which === "the recall";
            expect(answers).toEqual(isRecalled ? [200, 0] : [1, 409]);
            const [march] = await saved(owner);
            expect(march.result).toMatchObject({ outcome: isRecalled ? "recalled" : "fought" });
            expect(await points()).toHaveLength(isRecalled ? 0 : 1);
            expect(await waitingIds(state)).toEqual([]);
        }
    );

    it("lands it first when it falls due in the middle of the recall", async () => {
        const owner = await hunter([6, 0]);
        // How often the clock is read before the landing: one more time in each round.
        let readsBefore = 0;
        const ticking = await createApp({
            databaseUrl: state.databaseUrl,
            authSecret: "test",
            contentPackDir: packDir,
            clock: { now: () => addMilliseconds(state.now, readsBefore-- > 0 ? -1 : 0) },
        });
        onTestFinished(() => ticking.close());

        for (let reads = 0, before = false; !before; reads++) {
            const { id, arrivesAt, returnsAt } = await hunt(owner);
            state.now = arrivesAt;
            readsBefore = reads;
            const recalled = await owner.recallMarch(id, ticking);

            const march = (await saved(owner)).at(-1)!;
            before = march.result?.outcome === "recalled";
            // Never both, nor a march that turned back at the spawn.
            expect(recalled.statusCode, `after ${reads} reads`).toBe(before ? 200 : 409);
            expect(march.arrivesAt < arrivesAt).toBe(before);
            state.now = returnsAt;
        }
    });
});

describe("two servers whose clocks are 5 seconds apart", () => {
    it("tell one story of two marches to one spawn, though the slower one sends the earlier", async () => {
        const [fast, slow] = [await hunter([6, 0]), await hunter([1, 0])];
        const { arrivesAt } = await hunt(fast);
        // Longer than it takes the slow server's march, which is almost there.
        state.now = addSeconds(arrivesAt, -4);
        const behind = app;
        await fast.view(await server(5000));
        expect(await points()).toMatchObject([{ asOf: arrivesAt }]);

        const late = await hunt(slow, behind);

        // It can't be there before the fight that emptied the spawn.
        expect(late.startedAt).toEqual(arrivesAt);
        state.now = late.arrivesAt;
        expect(await outcomeOf(slow)).toEqual({ outcome: "no-target" });
        expect(await outcomeOf(fast)).toMatchObject({ outcome: "fought" });
    });

    it("send after the fight that the faster one is saving", async () => {
        const slow = await hunter([1, 0]);
        const [{ id: worldId }] = await state.database.select().from(schema.worlds);
        const point = { worldId, pointId: `spawn:${SPAWN}` };
        const fight = addSeconds(state.now, 4);

        const { sending } = await transaction(state, async ({ arrivals, mapPoints }) => {
            await arrivals.lockPoints([point]);
            const waiting = hunt(slow);
            await expectSessions(state.database, "wait_event_type = 'Lock'", 1);
            await mapPoints.save(point, { asOf: fight, backAt: null });
            // Not the promise itself, which the transaction would wait for.
            return { sending: waiting };
        });

        expect((await sending).startedAt).toEqual(fight);
    });
});

it("lets players send to one spawn side by side", async () => {
    const [slow, quick] = [await hunter([6, 0]), await hunter([0, 6])];
    await state.database.execute(`
        create function slow_march() returns trigger language plpgsql as $$ begin
            if new.base_id = '${slow.id}' then perform pg_sleep(3); end if;
            return new;
        end $$;
        create trigger slow_march before insert on marches
            for each row execute function slow_march();
    `);
    let isSent = false;
    const sending = hunt(slow).finally(() => (isSent = true));
    await expectSessions(state.database, "wait_event = 'PgSleep'", 1);

    await hunt(quick);

    // It didn't wait for the other one, and held no connection meanwhile.
    expect(isSent).toBe(false);
    await sending;
});

describe("a rally that reaches a spawn", () => {
    it("lands once for everybody, and one win empties the spawn once", async () => {
        const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
        const rival = await hunter([12, 0]);
        state.now = addSeconds(launchAt, 10);
        const after = await hunt(rival);
        expect(after.arrivesAt > arrivesAt).toBe(true);
        state.now = addSeconds(arrivesAt, 1);

        expect(await worker().processDue()).toMatchObject({ applied: 2, failures: [] });

        const [own, joined] = [(await saved(leader))[0], (await saved(joiner))[0]];
        for (const march of [own, joined]) {
            expect(march).toMatchObject({
                result: { outcome: "fought", winner: "attacker" },
                rallyParticipantBaseIds: [leader.id, joiner.id],
            });
        }
        expect(await points()).toMatchObject([
            { asOf: arrivesAt, backAt: addSeconds(arrivesAt, RESPAWN_SECONDS) },
        ]);
        expect(await waitingIds(state)).toEqual([after.id]);
        state.now = after.arrivesAt;
        expect(await outcomeOf(rival)).toEqual({ outcome: "no-target" });
        state.now = joined.returnsAt;
        expect(await joiner.inbox()).toMatchObject([
            { type: "march.fought", payload: { rallyId, spawnId: SPAWN } },
        ]);
    });

    it.each(["called off", "called back"])("leaves nothing on the list when %s", async (how) => {
        const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
        if (how === "called back") {
            state.now = addSeconds(launchAt, 5);
        }
        const recalled = await leader.call("POST", `/rallies/${rallyId}/recall`, {});
        expect(recalled.statusCode, recalled.body).toBe(200);

        expect(await waitingIds(state)).toEqual([]);
        state.now = addSeconds(arrivesAt, 600);
        for (const owner of [leader, joiner]) {
            expect(await owner.view()).toMatchObject({
                units: { "unit-a": 10 },
                marches: [{ result: { outcome: "recalled" } }],
            });
        }
        expect(await points()).toEqual([]);
    });

    it("can't be called back by a clock 5 seconds behind once it has landed", async () => {
        const { leader, rallyId, launchAt, arrivesAt } = await rally();
        state.now = launchAt;
        await worker().processDue();
        state.now = addSeconds(arrivesAt, -4);
        await leader.view(await server(5000));

        const refused = await leader.call("POST", `/rallies/${rallyId}/recall`, {});

        expect(refused.json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
        expect((await saved(leader))[0].result).toMatchObject({ outcome: "fought" });
    });
});

/** Fails until it is ended, or has an operator end it. */
async function endLanding(id: string, broken: ArrivalKind, how: string) {
    if (how === "by an operator") {
        expect((await cancel(id)).statusCode).toBe(204);
        return;
    }
    const failingWorker = failing(broken);
    for (let tries = 1; tries < MAX_TRIES; tries++) {
        expect(await failingWorker.processDue()).toMatchObject({ applied: 0, ended: [] });
        state.now = (await listed(state, id))!.retryAt!;
    }
    expect((await failingWorker.processDue()).ended).toMatchObject([{ id }]);
}

describe("a landing that can't be processed", () => {
    it.each(["after failing too often", "by an operator"])(
        "ends %s: a march walks home whole, and the spawn stays up",
        async (how) => {
            const owner = await hunter([6, 0]);
            const { id, arrivesAt, returnsAt } = await hunt(owner);
            state.now = arrivesAt;

            await endLanding(id, spawnMarchArrivals, how);

            expect(await endedArrivals(state)).toMatchObject([{ id, kind: "spawn-march" }]);
            expect(await points()).toEqual([]);
            state.now = returnsAt;
            expect((await owner.view()).units).toEqual({ "unit-a": 10 });
            const [recalled, returned] = await owner.inbox();
            expect(recalled).toMatchObject({ type: "march.recalled", payload: { reward: {} } });
            expect(returned).toMatchObject({
                type: "march.returned",
                at: arrivesAt.toISOString(),
                payload: { marchId: id, spawnId: SPAWN },
            });
        }
    );

    it.each(["after failing too often", "by an operator"])(
        "ends %s: everybody in a rally walks home whole, and the spawn stays up",
        async (how) => {
            const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
            state.now = launchAt;
            await worker().processDue();
            state.now = arrivesAt;

            await endLanding(rallyId, spawnRallyLandingArrivals, how);

            expect(await points()).toEqual([]);
            state.now = addSeconds(arrivesAt, 600);
            for (const owner of [leader, joiner]) {
                expect((await owner.view()).units).toEqual({ "unit-a": 10 });
                const [recalled, returned] = await owner.inbox();
                expect(recalled).toMatchObject({ type: "march.recalled" });
                expect(returned).toMatchObject({
                    type: "rally.returned",
                    at: arrivesAt.toISOString(),
                    payload: { rallyId, spawnId: SPAWN, targetBaseId: null },
                });
            }
        }
    );
});

/** What a server of the version before runs to send a march to a spawn. */
const oldArrival = (marchId: string) => `
    insert into spawn_arrivals (world_id, spawn_id, march_id, arrives_at, army, modifiers)
    select world_id, spawn_id, id, arrives_at, army, modifiers from marches where id = '${marchId}'
`;

describe("beside a server from before hunts were on the list", () => {
    it("lets that server send no march to a spawn, nor start a rally on one", async () => {
        const owner = await hunter([6, 0]);
        const { id } = await hunt(owner);

        await expect(state.database.execute(oldArrival(id))).rejects.toMatchObject({
            cause: { code: "23514" },
        });
    });

    it("leaves alone what it called back", async () => {
        const owner = await hunter([9, 0]);
        const { id, arrivesAt } = await hunt(owner);
        const { leader, joiner, rallyId, launchAt, arrivesAt: landsAt } = await rally();
        state.now = launchAt;
        await worker([...ARRIVAL_KINDS].filter((kind) => kind !== spawnMarchArrivals)).processDue();
        // It dates both recalls, and doesn't know that they are on the list.
        const turned = addMilliseconds(arrivesAt, -1000).toISOString();
        await state.database.execute(`
            update marches set result = '{"outcome": "recalled"}', arrives_at = '${turned}'
                where id = '${id}';
            update rallies set recalled_at = '${addSeconds(launchAt, 5).toISOString()}'
        `);
        state.now = addSeconds(landsAt, 600);

        expect(await worker().processDue()).toMatchObject({ applied: 2, failures: [] });

        expect(await points()).toEqual([]);
        for (const [player, march] of [
            [owner, id],
            [leader, rallyId],
        ] as const) {
            expect((await saved(player))[0]).toMatchObject({ id: march });
        }
        for (const player of [owner, leader, joiner]) {
            expect((await player.view()).units).toEqual({ "unit-a": 10 });
        }
    });
});

/**
 * Goes back to the version before, with the statements that the docs give operators: first to the
 * one before nodes kept their state, whose migration came later.
 */
const undo = async () => {
    for (const page of ["gathering", "map-encounters-marches"]) {
        const docs = new URL(`../../../docs/content-pack/${page}.md`, import.meta.url);
        const [, statements] = /```sql\n([^`]+)```/.exec(await readFile(docs, "utf8"))!;
        await state.database.transaction((undoing) => undoing.execute(statements));
    }
};
const migrate = async () => {
    const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
    const files = await readdir(drizzle);
    for (const ending of ["_hunts_on_time.sql", "_nodes_on_time.sql"]) {
        const file = files.find((name) => name.endsWith(ending))!;
        const migration = await readFile(join(drizzle, file), "utf8");
        await state.database.transaction((migrating) => migrating.execute(migration));
    }
};

describe("the migration", () => {
    it("goes on with a rally that gathers, and lands it", async () => {
        const { leader, joiner, arrivesAt } = await rally();
        await undo();

        await migrate();

        state.now = arrivesAt;
        expect(await worker().processDue()).toMatchObject({ applied: 2, failures: [] });
        for (const owner of [leader, joiner]) {
            expect(await outcomeOf(owner)).toMatchObject({ outcome: "fought" });
        }
    });

    it.each(["on their way", "landed with nobody saved"])(
        "lets marches and rallies %s fight, each once and none for another",
        async (when) => {
            const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
            const [near, far] = [await hunter([8, 0]), await hunter([9, 0])];
            state.now = launchAt;
            await worker().processDue();
            const sent = [await hunt(near), await hunt(far)];
            await undo();
            if (when !== "on their way") {
                state.now = addSeconds(sent[1].arrivesAt, 600);
            }

            await migrate();

            expect(await waitingIds(state)).toEqual(
                [rallyId, ...sent.map(({ id }) => id)].toSorted()
            );
            expect(await state.database.select().from(schema.spawnArrivals)).toEqual([]);
            state.now = addSeconds(arrivesAt, 600);
            expect(await worker().processDue()).toMatchObject({ applied: 3, failures: [] });
            for (const owner of [leader, joiner, near, far]) {
                expect(await outcomeOf(owner)).toMatchObject({
                    outcome: "fought",
                    winner: "attacker",
                });
            }
            // They leave the spawn up for whoever is sent now.
            expect(await points()).toEqual([]);
        }
    );

    it.each([
        ["no-target", { outcome: "no-target" }],
        [
            "fought",
            {
                outcome: "fought",
                winner: "attacker",
                rounds: 1,
                attackerLosses: {},
                defenderLosses: { "unit-a": 2 },
            },
        ],
    ])("tells the others in a rally what is saved for one of them: %s", async (outcome, result) => {
        const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
        state.now = launchAt;
        await worker().processDue();
        await undo();
        await state.database.execute(`
                update marches set result = '${JSON.stringify(result)}',
                    rally_participant_base_ids = array['${leader.id}', '${joiner.id}']::uuid[]
                    where id = '${rallyId}';
                update bases set resources_at = '${arrivesAt.toISOString()}'
                    where id = '${leader.id}'
            `);
        state.now = addSeconds(arrivesAt, 1);

        await migrate();

        expect(await waitingIds(state)).toEqual(outcome === "fought" ? [rallyId] : []);
        const [own, joined] = [await outcomeOf(leader), await outcomeOf(joiner)];
        expect(own).toEqual(result);
        expect(joined).toMatchObject({ outcome });
        expect((await saved(joiner))[0].rallyParticipantBaseIds).toEqual([leader.id, joiner.id]);
    });

    it("leaves out what is over, called off or called back", async () => {
        const { leader, joiner, rallyId, launchAt, arrivesAt } = await rally();
        const owner = await hunter([8, 0]);
        const { id } = await hunt(owner);
        await owner.recallMarch(id);
        state.now = addSeconds(launchAt, 5);
        await leader.call("POST", `/rallies/${rallyId}/recall`, {});
        await undo();

        await migrate();

        expect(await waitingIds(state)).toEqual([]);
        state.now = addSeconds(arrivesAt, 600);
        for (const player of [owner, leader, joiner]) {
            expect((await player.view()).units).toEqual({ "unit-a": 10 });
        }
    });
});
