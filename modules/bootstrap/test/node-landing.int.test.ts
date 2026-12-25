import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    ARRIVAL_KINDS,
    gatheringEndArrivals,
    nodeMarchArrivals,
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
    waitingIds,
} from "./arrival-fixture.js";
import { attackPack, attackPlayer, removePack, type AttackPlayer } from "./attack-players.js";
import { inBaseLockOrder } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { expectSessions, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** 300 beta at (6, 10), 1 a second, back 600 seconds after it is empty. A unit carries 100. */
const NODE = "node-1";
const AMOUNT = 300;
const RESPAWN_SECONDS = 600;

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    packDir = await attackPack();
    // Bases of one tile make every walk exact: six tiles are a minute, and none is a second.
    const path = join(packDir, "map.json");
    const map = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...map, baseSize: 1 }));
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
const failingAt = (broken: ArrivalKind) =>
    worker([
        ...ARRIVAL_KINDS.filter((kind) => kind !== broken),
        { ...broken, apply: () => Promise.reject(new Error("told to fail")) },
    ]);
/** How many arrivals the worker applied. */
const process = async () => {
    const { applied, failures } = await worker().processDue();
    expect(failures).toEqual([]);
    return applied;
};

/** A base with 10 units, `right` and `below` so many tiles from the node. */
const gatherer = ([right, below]: [right: number, below: number], units = 10) =>
    attackPlayer(app, state, { at: [6 + right, below - 30], units });

async function gather(owner: AttackPlayer, units: number, on = app) {
    const sent = await owner.call(
        "POST",
        "/marches",
        { nodeId: NODE, army: { "unit-a": units } },
        on
    );
    expect(sent.statusCode, sent.body).toBe(201);
    const { id, startedAt, arrivesAt } = sent
        .json<{ marches: Array<Record<string, string>> }>()
        .marches.at(-1)!;
    return { id, startedAt: new Date(startedAt), arrivesAt: new Date(arrivesAt) };
}

/** The base's marches as they are saved, first sent first. */
const saved = async (owner: AttackPlayer) =>
    (await state.database.select().from(schema.marches).orderBy(schema.marches.startedAt)).filter(
        ({ baseId }) => baseId === owner.id
    );
const outcomeOf = async (owner: AttackPlayer, on = app) =>
    (await owner.view(on)).marches.at(-1)!.result;
const node = async () => {
    const points = await state.database.select().from(schema.mapPoints);
    return points.find(({ pointId }) => pointId === `node:${NODE}`) ?? null;
};
const arrivalsOf = (kind: string) =>
    state.database
        .select()
        .from(schema.arrivals)
        .then((rows) => rows.filter((row) => row.kind === kind));

async function onMap(viewer: AttackPlayer) {
    const [world] = await state.database.select().from(schema.worlds);
    const map = await app.inject({ url: `/map?worldId=${world.id}`, headers: viewer.headers });
    const { left, occupiedBy, respawnsAt } = map
        .json<{ nodes: Array<Record<string, unknown>> }>()
        .nodes.find(({ id }) => id === NODE)!;
    return { left, occupiedBy, respawnsAt };
}

const cancel = (id: string) =>
    app.inject({
        method: "POST",
        url: `/admin/arrivals/${id}/cancel`,
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
    });

/** `holder` with 3 units on the node since `heldSince`, which gather for 300 seconds. */
async function heldNode(units = 3) {
    const holder = await gatherer([6, 0]);
    const { id, arrivesAt: heldSince } = await gather(holder, units);
    state.now = heldSince;
    expect(await process()).toBe(1);
    return { holder, id, heldSince };
}

describe("a march that gathers", () => {
    it("takes the node and is done on time, with nobody reading", async () => {
        const owner = await gatherer([6, 0]);
        await state.database.execute(`update bases set resources = '{"beta": 7}'`);
        const { id, arrivesAt } = await gather(owner, 3);
        expect(await waitingIds(state)).toEqual([id]);

        state.now = addSeconds(arrivesAt, 30);
        // The map waits for nobody.
        const untouched = { left: AMOUNT, occupiedBy: null, respawnsAt: null };
        expect(await onMap(owner)).toEqual(untouched);
        expect(await process()).toBe(1);
        expect(await onMap(owner)).toEqual({ ...untouched, occupiedBy: owner.id });
        expect(await settledAt(state, owner.id)).toEqual(arrivesAt);
        const endsAt = addSeconds(arrivesAt, AMOUNT);
        expect(await arrivalsOf("gathering-end")).toMatchObject([
            { dueAt: endsAt, pointId: `node:${NODE}`, detailId: id },
        ]);
        expect((await owner.view()).marches).toMatchObject([
            { phase: "gathering", result: null, returnsAt: addSeconds(endsAt, 60).toISOString() },
        ]);

        state.now = addSeconds(endsAt, 30);
        expect(await process()).toBe(1);

        expect(await waitingIds(state)).toEqual([]);
        const back = addSeconds(endsAt, RESPAWN_SECONDS);
        expect(await onMap(owner)).toEqual({
            left: 0,
            occupiedBy: null,
            respawnsAt: back.toISOString(),
        });
        const [march] = await saved(owner);
        expect(march).toMatchObject({
            result: { outcome: "gathered", gathered: { beta: AMOUNT }, losses: {} },
            returnsAt: addSeconds(endsAt, 60),
            returned: false,
        });
        state.now = march.returnsAt;
        expect(await owner.inbox()).toMatchObject([
            { type: "march.gathered", at: march.returnsAt.toISOString(), payload: { marchId: id } },
        ]);
        expect((await owner.view()).resources.beta.amount).toBe(7 + AMOUNT);
        state.now = back;
        expect(await onMap(owner)).toEqual(untouched);
    });

    it.each(["the worker", "the holder", "the attacker"])(
        "fights whoever comes, once, whoever looks first: %s",
        async (by) => {
            const { holder, id, heldSince } = await heldNode();
            const raider = await gatherer([0, 6]);
            const raid = await gather(raider, 2);
            const before = (await arrivalsOf("gathering-end"))[0];
            state.now = addSeconds(raid.arrivesAt, 10);

            if (by === "the worker") {
                expect(await process()).toBe(1);
            } else {
                await (by === "the holder" ? holder : raider).view();
            }

            const { result } = (await saved(raider))[0];
            expect(result).toMatchObject({ outcome: "fought", winner: "defender" });
            const [report] = await holder.inbox();
            expect(report).toMatchObject({
                id: raid.id,
                type: "march.attacked",
                at: raid.arrivesAt.toISOString(),
                payload: { marchId: id, attackerBaseId: raider.id, nodeId: NODE, result },
            });
            // It is done sooner with those it has left, in place of the end before.
            const lost = report.payload.result.defenderLosses["unit-a"];
            expect(lost).toBeGreaterThan(0);
            const endsAt = addSeconds(heldSince, 100 * (3 - lost));
            const ends = await arrivalsOf("gathering-end");
            expect(ends).toMatchObject([{ dueAt: endsAt, detailId: id }]);
            expect(endsAt < before.dueAt).toBe(true);
            state.now = endsAt;
            expect(await process()).toBe(1);
            expect((await saved(holder))[0].result).toEqual({
                outcome: "gathered",
                gathered: { beta: 100 * (3 - lost) },
                losses: { "unit-a": lost },
            });
            expect(await holder.inbox()).toHaveLength(1);
        }
    );

    it("gives way to one that beats it, and leaves no end of its own behind", async () => {
        const { holder } = await heldNode();
        const raider = await gatherer([0, 6]);
        const raid = await gather(raider, 10);
        state.now = raid.arrivesAt;

        expect(await process()).toBe(1);

        expect((await saved(holder))[0].result).toMatchObject({
            outcome: "gathered",
            gathered: {},
            losses: { "unit-a": 3 },
        });
        expect((await holder.inbox())[0].payload.lost).toEqual({ beta: 60 });
        expect(await node()).toMatchObject({ left: AMOUNT, holder: { baseId: raider.id } });
        expect(await arrivalsOf("gathering-end")).toMatchObject([{ detailId: raid.id }]);
    });

    it("judges who is allied at the arrival", async () => {
        const { holder } = await heldNode();
        const friend = await gatherer([0, 6]);
        const visit = await gather(friend, 5);
        await allianceOf(holder, friend);
        state.now = visit.arrivesAt;
        await friend.view();
        expect(await outcomeOf(friend)).toEqual({ outcome: "occupied" });
        expect(await holder.inbox()).toEqual([]);

        // One that left before it arrives fights.
        const again = await gather(friend, 5);
        expect((await friend.post("/leave")).statusCode).toBe(200);
        state.now = again.arrivesAt;
        await holder.view();
        expect(await holder.inbox()).toMatchObject([{ type: "march.attacked" }]);
    });

    it("lets one that leaves at the moment another arrives be gone before it", async () => {
        const { holder, heldSince } = await heldNode(1);
        const next = await gatherer([0, 6]);
        const endsAt = addSeconds(heldSince, 100);
        state.now = addSeconds(endsAt, -60);
        expect((await gather(next, 5)).arrivesAt).toEqual(endsAt);
        state.now = endsAt;

        await next.view();

        expect(await holder.inbox()).toEqual([]);
        expect((await saved(holder))[0].result).toMatchObject({ gathered: { beta: 100 } });
        expect(await node()).toMatchObject({ left: 200, holder: { baseId: next.id } });
    });

    it("holds back what reaches its holder later, for as long as it can't be processed", async () => {
        const { holder } = await heldNode();
        const [raider, robber] = [await gatherer([0, 6]), await gatherer([12, 0])];
        const { id, arrivesAt } = await gather(raider, 10);
        state.now = addSeconds(state.now, 1);
        const attack = await robber.attack(holder, 3);
        expect(attack.arrivesAt > arrivesAt).toBe(true);
        state.now = attack.arrivesAt;

        const { applied, failures } = await failingAt(nodeMarchArrivals).processDue();

        expect(applied).toBe(0);
        expect(failures).toMatchObject([{ arrival: { id } }]);
        // Nor does the holder get past it by itself.
        expect((await holder.call("GET", "")).json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        state.now = addSeconds(state.now, 5);
        expect(await process()).toBe(2);
    });

    it("keeps its node through maintenance, which settles nobody for it", async () => {
        const { holder, heldSince } = await heldNode();
        state.now = addSeconds(heldSince, 100);
        const pruned = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.json()).toMatchObject({ settledBases: 0, pendingBases: [] });
        expect(await node()).toMatchObject({ holder: { baseId: holder.id } });
    });
});

describe("a pack that changes while somebody gathers", () => {
    it("changes nothing for whoever holds the node, and counts from the next one on", async () => {
        const { holder, heldSince } = await heldNode();
        const next = await gatherer([0, 6]);
        const pack = loadContentPack(packDir);
        const nodes = pack.map.nodes.map((each) => ({ ...each, amount: 50, respawnSeconds: 1 }));
        const later = { ...pack, map: { ...pack.map, nodes } };
        const endsAt = addSeconds(heldSince, AMOUNT);
        state.now = endsAt;
        await worker(ARRIVAL_KINDS, later).processDue();
        const backAt = addSeconds(endsAt, RESPAWN_SECONDS);
        expect(await node()).toMatchObject({ backAt, holder: null });
        expect((await saved(holder))[0].result).toMatchObject({ gathered: { beta: AMOUNT } });

        state.now = backAt;
        const { arrivesAt } = await gather(next, 5);
        state.now = arrivesAt;
        await worker(ARRIVAL_KINDS, later).processDue();
        expect(await node()).toMatchObject({ left: 50 });
    });

    it("lets the holder finish on a node that isn't in the pack any more", async () => {
        const { holder, heldSince } = await heldNode();
        const visitor = await gatherer([0, 6]);
        const { arrivesAt } = await gather(visitor, 9);
        const pack = loadContentPack(packDir);
        const without = { ...pack, map: { ...pack.map, nodes: [] } };
        state.now = arrivesAt;
        await worker(ARRIVAL_KINDS, without).processDue();
        expect((await saved(visitor))[0].result).toEqual({ outcome: "no-target" });
        state.now = addSeconds(heldSince, AMOUNT);
        await worker(ARRIVAL_KINDS, without).processDue();
        expect((await saved(holder))[0].result).toMatchObject({ gathered: { beta: AMOUNT } });
    });
});

describe("a recall", () => {
    it("from the node leaves at once with what it has", async () => {
        const { holder, id, heldSince } = await heldNode();
        state.now = addMilliseconds(heldSince, 40_500);

        const recalled = await holder.recallMarch(id);

        expect(recalled.json().marches).toMatchObject([
            {
                phase: "returning",
                result: { outcome: "gathered", gathered: { beta: 40 }, losses: {} },
                returnsAt: addSeconds(state.now, 60).toISOString(),
            },
        ]);
        expect(await waitingIds(state)).toEqual([]);
        expect(await node()).toMatchObject({ asOf: state.now, left: 260, holder: null });
        expect((await holder.recallMarch(id)).statusCode).toBe(409);
    });

    it("on the way takes it off the list, and the node never hears of it", async () => {
        const owner = await gatherer([6, 0]);
        const { id, arrivesAt } = await gather(owner, 3);
        state.now = addMilliseconds(arrivesAt, -1);
        expect((await owner.recallMarch(id)).statusCode).toBe(200);
        expect(await waitingIds(state)).toEqual([]);
        state.now = addSeconds(arrivesAt, 600);
        expect(await outcomeOf(owner)).toEqual({ outcome: "recalled" });
        expect(await node()).toBeNull();
    });

    it.each([0, 1000])(
        "%i ms after an enemy landed fights first, though no worker ran",
        async (lateMs) => {
            const { holder, id } = await heldNode();
            const raider = await gatherer([0, 6]);
            const { arrivesAt } = await gather(raider, 10);
            state.now = addMilliseconds(arrivesAt, lateMs);

            const refused = await holder.recallMarch(id);

            expect(refused.json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
            expect((await saved(holder))[0].result).toMatchObject({ losses: { "unit-a": 3 } });
        }
    );

    it("a millisecond before an enemy lands gets away with what it has", async () => {
        const { holder, id } = await heldNode();
        const raider = await gatherer([0, 6]);
        const { arrivesAt } = await gather(raider, 10);
        state.now = addMilliseconds(arrivesAt, -1);
        expect((await holder.recallMarch(id)).statusCode).toBe(200);
        state.now = arrivesAt;
        await process();
        expect((await saved(holder))[0].result).toMatchObject({ gathered: { beta: 59 } });
        expect(await node()).toMatchObject({ left: AMOUNT - 59, holder: { baseId: raider.id } });
        expect(await holder.inbox()).toEqual([]);
    });

    it.each(["the recall", "the end"])(
        "by a clock 5 seconds behind comes wholly before the end or after it: %s first",
        async (which) => {
            const { holder, id, heldSince } = await heldNode();
            state.now = addSeconds(heldSince, AMOUNT);
            const behind = await server(-5000);
            const recalling = async () => (await holder.recallMarch(id, behind)).statusCode;

            const order = which === "the recall" ? [recalling, process] : [process, recalling];
            const answers = await inBaseLockOrder<number>(state.database, holder.id, order);

            const isRecalled = which === "the recall";
            expect(answers).toEqual(isRecalled ? [200, 0] : [1, 409]);
            const gathered = isRecalled ? AMOUNT - 5 : AMOUNT;
            expect((await saved(holder))[0].result).toMatchObject({ gathered: { beta: gathered } });
            expect(await node()).toMatchObject({ left: isRecalled ? 5 : null, holder: null });
            expect(await waitingIds(state)).toEqual([]);
        }
    );

    it.each(["the recall", "the landing"])(
        "by a clock 5 seconds behind comes wholly before an enemy's landing or after it: %s first",
        async (which) => {
            const { holder, id } = await heldNode();
            const raider = await gatherer([0, 6]);
            const { arrivesAt } = await gather(raider, 10);
            state.now = arrivesAt;
            const behind = await server(-5000);
            const recalling = async () => (await holder.recallMarch(id, behind)).statusCode;

            const order = which === "the recall" ? [recalling, process] : [process, recalling];
            const answers = await inBaseLockOrder<number>(state.database, holder.id, order);

            const isRecalled = which === "the recall";
            expect(answers).toEqual([isRecalled ? 200 : 1, isRecalled ? 1 : 409]);
            expect((await saved(holder))[0].result).toMatchObject(
                isRecalled
                    ? { gathered: { beta: 55 }, losses: {} }
                    : { gathered: {}, losses: { "unit-a": 3 } }
            );
            // Never more than the node had.
            expect(await node()).toMatchObject({
                left: isRecalled ? AMOUNT - 55 : AMOUNT,
                holder: { baseId: raider.id },
            });
        }
    );

    it("by a clock ahead can't get away from a march that is still being sent either", async () => {
        const { holder, id } = await heldNode();
        const raider = await gatherer([0, 0]);
        const ahead = await server(5000);
        await state.database.execute(`
            create function wait_for_test() returns trigger language plpgsql as $$ begin
                perform pg_advisory_xact_lock(1);
                return null;
            end $$;
            create trigger wait_for_test after insert on arrivals
                for each row when (new.kind = 'node-march') execute function wait_for_test();
        `);

        const { sending, recalling } = await state.database.transaction(async (holding) => {
            await holding.execute("select pg_advisory_xact_lock(1)");
            const sent = gather(raider, 10);
            await expectSessions(state.database, "wait_event = 'advisory'", 1);
            const recall = holder.recallMarch(id, ahead);
            // It waits for the node, which the send shares.
            await expectSessions(state.database, "wait_event = 'advisory'", 2);
            // Not the promises themselves, which the transaction would wait for.
            return { sending: sent, recalling: recall };
        });

        expect((await sending).arrivesAt < addSeconds(state.now, 5)).toBe(true);
        expect((await recalling).json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
        expect((await saved(holder))[0].result).toMatchObject({ losses: { "unit-a": 3 } });
    });

    it("by a clock ahead can't get away from a march that lands before it", async () => {
        const { holder, id } = await heldNode();
        const raider = await gatherer([0, 0]);
        const ahead = await server(5000);
        const { arrivesAt } = await gather(raider, 10);
        expect(arrivesAt < addSeconds(state.now, 5)).toBe(true);

        const refused = await holder.recallMarch(id, ahead);

        expect(refused.json()).toMatchObject({ error: "MARCH_NOT_RECALLABLE" });
        expect((await saved(holder))[0].result).toMatchObject({ losses: { "unit-a": 3 } });
    });
});

describe("two servers whose clocks are 5 seconds apart", () => {
    it("send no march that arrives before what is saved at the node", async () => {
        const { holder, id, heldSince } = await heldNode();
        const late = await gatherer([1, 0]);
        const ahead = await server(5000);
        expect((await holder.recallMarch(id, ahead)).statusCode).toBe(200);
        expect(await node()).toMatchObject({ asOf: addSeconds(heldSince, 5), left: 295 });

        const sent = await gather(late, 10);

        expect(sent.startedAt).toEqual(addSeconds(heldSince, 5));
        state.now = sent.arrivesAt;
        await process();
        expect(await node()).toMatchObject({ left: 295, holder: { baseId: late.id } });
        expect(await holder.inbox()).toEqual([]);
    });

    it("tell one story when the one that comes joins the holder's alliance after it landed", async () => {
        const { holder } = await heldNode(4);
        const allianceId = await allianceOf(holder);
        const comer = await gatherer([0, 6]);
        const { arrivesAt } = await gather(comer, 8);
        expect((await comer.post("/request", { allianceId })).statusCode).toBe(200);
        const ahead = await server(5000);
        state.now = addSeconds(arrivesAt, -4);
        // By the clock ahead it has arrived, so the holder's save has the fight.
        expect((await holder.save(ahead)).statusCode).toBe(200);

        // By the other clock it hasn't yet.
        expect((await holder.post("/approve", { baseId: comer.id })).statusCode).toBe(200);

        state.now = addSeconds(arrivesAt, 600);
        expect((await saved(holder))[0].result).toMatchObject({ losses: { "unit-a": 4 } });
        expect(await holder.inbox()).toMatchObject([
            { type: "march.gathered" },
            { type: "march.attacked", payload: { result: { winner: "attacker" } } },
        ]);
        expect(await outcomeOf(comer)).toMatchObject({ outcome: "gathered" });
    });
});

it("lets players send to one node side by side", async () => {
    const [slow, quick] = [await gatherer([6, 0]), await gatherer([0, 6])];
    await state.database.execute(`
        create function slow_march() returns trigger language plpgsql as $$ begin
            if new.base_id = '${slow.id}' then perform pg_sleep(3); end if;
            return new;
        end $$;
        create trigger slow_march before insert on marches
            for each row execute function slow_march();
    `);
    let isSent = false;
    const sending = gather(slow, 1).finally(() => (isSent = true));
    await expectSessions(state.database, "wait_event = 'PgSleep'", 1);

    await gather(quick, 1);

    expect(isSent).toBe(false);
    await sending;
});

/** Fails until it is ended, or has an operator end it. */
async function endArrival(id: string, broken: ArrivalKind, how: string) {
    if (how === "by an operator") {
        expect((await cancel(id)).statusCode).toBe(204);
        return;
    }
    const failing = failingAt(broken);
    for (let tries = 1; tries < MAX_TRIES; tries++) {
        expect(await failing.processDue()).toMatchObject({ applied: 0, ended: [] });
        state.now = (await listed(state, id))!.retryAt!;
    }
    expect((await failing.processDue()).ended).toMatchObject([{ id }]);
}

describe("an arrival at a node that can't be processed", () => {
    it.each(["after failing too often", "by an operator"])(
        "ends %s: the march walks home whole, and the holder isn't disturbed",
        async (how) => {
            const { holder, id: heldBy } = await heldNode();
            const raider = await gatherer([0, 6]);
            const { id, arrivesAt } = await gather(raider, 10);
            state.now = arrivesAt;

            await endArrival(id, nodeMarchArrivals, how);

            expect(await endedArrivals(state)).toMatchObject([{ id, kind: "node-march" }]);
            expect(await node()).toMatchObject({ holder: { marchId: heldBy } });
            state.now = addSeconds(arrivesAt, 60);
            expect((await raider.view()).units).toEqual({ "unit-a": 10 });
            expect(await raider.inbox()).toMatchObject([
                { type: "march.recalled" },
                { type: "march.returned", payload: { marchId: id, nodeId: NODE } },
            ]);
            expect(await holder.inbox()).toEqual([]);
        }
    );

    it.each(["after failing too often", "by an operator"])(
        "ends %s: a march that is done gathering walks home with what it has, and frees the node",
        async (how) => {
            const { holder, id, heldSince } = await heldNode();
            const endsAt = addSeconds(heldSince, AMOUNT);
            state.now = endsAt;
            const [end] = await arrivalsOf("gathering-end");

            await endArrival(end.id, gatheringEndArrivals, how);

            expect(await node()).toMatchObject({
                holder: null,
                backAt: addSeconds(endsAt, RESPAWN_SECONDS),
            });
            state.now = addSeconds(endsAt, 60);
            expect(await holder.inbox()).toMatchObject([
                { type: "march.gathered", payload: { result: { gathered: { beta: AMOUNT } } } },
                {
                    type: "march.returned",
                    at: endsAt.toISOString(),
                    payload: { marchId: id, nodeId: NODE },
                },
            ]);
        }
    );
});

/** What a server from before nodes kept their state notes of a march to one. */
const NOTE_FOR_REPLAYS = `
    insert into node_arrivals (march_id, world_id, node_id, base_id, arrives_at, army, modifiers,
        load_percent, speed_percent)
    select id, world_id, node_id, base_id, arrives_at, army, modifiers, 0, 0 from marches
`;

describe("beside a server from before nodes kept their state", () => {
    it("lets that server send no march to a node, nor end one that gathers", async () => {
        const { id } = await heldNode();
        const refused = { cause: { code: "23514" } };
        await expect(state.database.execute(NOTE_FOR_REPLAYS)).rejects.toMatchObject(refused);
        for (const outcome of ["recalled", "gathered"]) {
            await expect(
                state.database.execute(`
                    update marches set result = '{"outcome": "${outcome}"}',
                        gather = gather || '{"recalledAt": null}' where id = '${id}'
                `)
            ).rejects.toMatchObject(refused);
        }
        // Nor drop the row of one that it takes for home.
        await expect(
            state.database.execute(`delete from marches where id = '${id}'`)
        ).rejects.toMatchObject({ cause: { code: "23503" } });
    });

    it("isn't misled by what that server saves of a march that gathers", async () => {
        const { holder, id } = await heldNode();
        const raider = await gatherer([0, 6]);
        const { arrivesAt } = await gather(raider, 2);
        state.now = arrivesAt;
        await process();
        const [march] = await saved(holder);
        // By a replay of its own, it forgets the fight.
        await state.database.execute(`
            update marches set returns_at = returns_at + interval '100 seconds',
                gather = gather - 'losses' || '{"recalledAt": null}' where id = '${id}'
        `);
        await holder.save();
        state.now = addMilliseconds(march.returnsAt, -1);
        await process();

        const [home] = await saved(holder);
        expect(home.returnsAt).toEqual(march.returnsAt);
        expect(home.result).toMatchObject({ losses: march.gather!.losses });
    });

    it("leaves alone what that server called back on its way", async () => {
        const owner = await gatherer([9, 0]);
        const { id, arrivesAt } = await gather(owner, 3);
        const turned = addMilliseconds(arrivesAt, -1000).toISOString();
        await state.database.execute(`
            update marches set result = '{"outcome": "recalled"}', arrives_at = '${turned}'
                where id = '${id}'
        `);
        state.now = addSeconds(arrivesAt, 600);

        expect(await process()).toBe(1);

        expect(await node()).toBeNull();
        expect((await owner.view()).units).toEqual({ "unit-a": 10 });
    });
});

/** Goes back to the version before, with the statements that the docs give operators. */
const undo = async () => {
    const docs = new URL("../../../docs/content-pack/gathering.md", import.meta.url);
    const [, statements] = /```sql\n([^`]+)```/.exec(await readFile(docs, "utf8"))!;
    await state.database.transaction((undoing) => undoing.execute(statements));
};
const migrate = async () => {
    const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
    const file = (await readdir(drizzle)).find((name) => name.endsWith("_nodes_on_time.sql"))!;
    const migration = await readFile(join(drizzle, file), "utf8");
    await state.database.transaction((migrating) => migrating.execute(migration));
};

describe("the migration", () => {
    beforeEach(() => {
        // The test's clock at the database's, which the migration goes by.
        state.now = new Date();
    });

    it("lets marches on their way meet at the node", async () => {
        const [first, second] = [await gatherer([6, 0]), await gatherer([0, 6])];
        await gather(first, 3);
        state.now = addSeconds(state.now, 10);
        const { arrivesAt } = await gather(second, 2);
        await undo();
        expect(await state.database.select().from(schema.arrivals)).toEqual([]);

        await migrate();

        expect(await state.database.execute("select * from node_arrivals")).toMatchObject({
            rows: [],
        });
        state.now = arrivesAt;
        expect(await process()).toBe(2);
        expect(await first.inbox()).toMatchObject([{ type: "march.attacked" }]);
    });

    it("lets those that have reached it gather on, each by itself, with nobody losing any", async () => {
        const [one, other, next] = [
            await gatherer([6, 0]),
            await gatherer([0, 6]),
            await gatherer([-6, 0]),
        ];
        const sent = [await gather(one, 3), await gather(other, 5)];
        const { arrivesAt } = sent[0];
        await undo();
        // Of the first, a server of before has saved that it lost a unit there.
        await state.database.execute(`
            update marches set started_at = started_at - interval '100 seconds',
                arrives_at = arrives_at - interval '100 seconds',
                returns_at = returns_at - interval '100 seconds';
            update node_arrivals set arrives_at = arrives_at - interval '100 seconds';
            update marches set gather = gather || '{"losses": {"unit-a": 1}, "recalledAt": null}'
                where id = '${sent[0].id}'
        `);

        await migrate();

        expect(await process()).toBe(2);
        expect(await node()).toBeNull();
        const recalled = await one.recallMarch(sent[0].id);
        expect(recalled.json().marches[0].result).toEqual({
            outcome: "gathered",
            // Since 40 seconds ago.
            gathered: { beta: 40 },
            losses: { "unit-a": 1 },
        });
        // The node itself is free and full for whoever comes now.
        const later = await gather(next, 1);
        state.now = later.arrivesAt;
        await process();
        expect(await node()).toMatchObject({ left: AMOUNT, holder: { baseId: next.id } });
        state.now = addSeconds(arrivesAt, 600);
        await process();
        expect((await saved(other))[0].result).toMatchObject({ gathered: { beta: AMOUNT } });
        expect(await waitingIds(state)).toEqual([]);
    });

    it("goes by the clock once it has the lock of all work, however long it waited", async () => {
        const { id } = await gather(await gatherer([6, 0]), 3);
        await undo();

        const migrating = await state.database.transaction(async (working) => {
            await working.execute("select pg_advisory_xact_lock_shared(4000000001)");
            await working.execute(`
                update marches set arrives_at =
                    date_trunc('milliseconds', clock_timestamp() + interval '6 seconds')
            `);
            const migration = migrate();
            await expectSessions(state.database, "wait_event = 'advisory'", 1);
            // By now a server whose clock is ahead may have saved what the march did there.
            const isNear = "arrives_at < clock_timestamp() + interval '5 seconds'";
            await expect
                .poll(() => working.execute(`select from marches where ${isNear}`), WAIT)
                .toMatchObject({ rowCount: 1 });
            // Not the promise itself, which the transaction would wait for.
            return { migration };
        });
        await migrating.migration;

        expect(await arrivalsOf("node-march")).toMatchObject([{ pointId: `node:${NODE}:${id}` }]);
    });

    it("leaves out what is over, and going back sends gatherers home with what they have", async () => {
        const back = await gatherer([0, 6]);
        const { id } = await gather(back, 1);
        await back.recallMarch(id);
        const holder = await gatherer([6, 0]);
        const { id: heldBy } = await gather(holder, 3);
        await state.database.execute(`
            update marches set started_at = started_at - interval '100 seconds',
                arrives_at = arrives_at - interval '100 seconds' where id = '${heldBy}';
            update arrival_bases set due_at = due_at;
            update arrivals set due_at = due_at - interval '100 seconds' where id = '${heldBy}'
        `);
        expect(await process()).toBe(1);

        await undo();

        const [march] = await saved(holder);
        const about40 = expect.toSatisfy((beta: number) => beta >= 40 && beta < 100);
        expect(march.result).toEqual({
            outcome: "gathered",
            gathered: { beta: about40 },
            losses: {},
        });
        expect(march.returnsAt.getTime()).toBeGreaterThan(state.now.getTime());
        await migrate();
        expect(await waitingIds(state)).toEqual([]);
    });
});
