import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ARRIVAL_KINDS, attackArrivals, type ArrivalKind } from "@4x-engine/application";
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
    waitingIds,
} from "./arrival-fixture.js";
import {
    attackPack,
    attackPlayer,
    RALLY_WAIT_SECONDS,
    removePack,
    type AttackBaseView,
    type AttackPlayer,
} from "./attack-players.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { expectSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    // Scouts walk as fast as marches: 6 tiles a minute.
    const scouting = { scoutSpeed: 360, grants: { marches: 5, scouts: 1, scoutDetail: 2 } };
    packDir = await attackPack(scouting);
});
afterAll(() => removePack(packDir));

/** A server without an arrivals worker, whose clock is `skewMs` ahead of the test's. */
async function server({ skewMs = 0, contentPackDir = packDir } = {}): Promise<FastifyInstance> {
    const started = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir,
        clock: { now: () => addMilliseconds(state.now, skewMs) },
        adminToken: "admin",
        maintenanceToken: "maintenance",
        pruneMarginMs: 5_000,
        accountDeletionGraceDays: 0,
    });
    onTestFinished(() => started.close());
    return started;
}

beforeEach(async () => {
    app = await server();
});

const players = async (...places: Array<Parameters<typeof attackPlayer>[2]>) => {
    const founded: Array<AttackPlayer> = [];
    for (const place of places) {
        founded.push(await attackPlayer(app, state, place));
    }
    return founded;
};

const worker = (kinds: ReadonlyArray<ArrivalKind> = ARRIVAL_KINDS) =>
    startWorker(state, kinds, { pack: loadContentPack(packDir) });

const broken: ArrivalKind = {
    ...attackArrivals,
    apply: () => Promise.reject(new Error("told to fail")),
};

const cancel = (id: string) =>
    app.inject({
        method: "POST",
        url: `/admin/arrivals/${id}/cancel`,
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
    });

const prune = async () =>
    (
        await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        })
    ).json();

const attackRows = () => state.database.select().from(schema.baseAttacks);

/** What a base holds of a resource as it is saved, without settling it. */
async function goods(...bases: Array<AttackPlayer>): Promise<number> {
    const rows = await state.database.select().from(schema.bases);
    return rows
        .filter(({ id }) => bases.some((base) => base.id === id))
        .reduce((sum, { resources }) => sum + resources.beta, 0);
}

/** An ally of the host with 5 of its 10 troops there, and an attacker that is still at home. */
async function garrisoned({ raiders = 8 } = {}) {
    const [host, ally, raider] = await players(
        { at: [6, 0], units: 3, defends: true },
        { at: [0, 0] },
        { at: [12, 0], units: raiders }
    );
    await allianceOf(host, ally);
    const { id, arrivesAt } = await ally.reinforce(host, 5);
    state.now = addSeconds(arrivesAt, 10);
    return { host, ally, raider, reinforcementId: id };
}

/** Every side of one fight tells the same of it; returns the host's report. */
async function sameForAll({
    host,
    ally,
    raider,
}: Record<"host" | "ally" | "raider", AttackPlayer>) {
    const [attacked, ...more] = await host.inbox();
    expect(attacked.type).toBe("base.attacked");
    expect(more).toEqual([]);
    const { marches } = await raider.view();
    expect(marches[0].result).toEqual(attacked.payload.result);
    const [fought, ...others] = await ally.inbox();
    expect(others).toEqual([]);
    expect(fought).toMatchObject({
        type: "garrison.fought",
        at: attacked.at,
        payload: {
            attackId: marches[0].id,
            lost: attacked.payload.allyLosses[ally.id],
            winner: attacked.payload.result.winner,
        },
    });
    return attacked;
}

describe("an attack that lands", () => {
    it("is saved for every side at once with nobody reading, however late", async () => {
        const { host, ally, raider } = await garrisoned({ raiders: 20 });
        const before = await goods(host);
        const { id, arrivesAt } = await raider.attack(host);
        expect(await waitingIds(state)).toEqual([id]);
        state.now = addMilliseconds(arrivesAt, -1);
        expect(await worker().processDue()).toMatchObject({ applied: 0 });
        expect((await host.view()).incoming).toMatchObject([{ marchId: id }]);

        state.now = addSeconds(arrivesAt, 300);
        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        for (const base of [host, ally, raider]) {
            expect(await settledAt(state, base.id)).toEqual(arrivesAt);
        }
        expect(await waitingIds(state)).toEqual([]);
        expect(await attackRows()).toEqual([]);
        const reports = await state.database.select().from(schema.reports);
        const told = reports.filter(({ at }) => at.getTime() === arrivesAt.getTime());
        expect(told.map(({ baseId, type }) => [type, baseId]).toSorted()).toEqual([
            ["base.attacked", host.id],
            ["garrison.fought", ally.id],
        ]);
        const attacked = await sameForAll({ host, ally, raider });
        expect(attacked.at).toBe(arrivesAt.toISOString());
        expect(attacked.payload.result.winner).toBe("attacker");
        expect(before - (await goods(host))).toBe(attacked.payload.lost.beta);
    });

    it.each(["host", "ally", "raider"] as const)(
        "is landed by a request of the %s when the worker is late, the same for all",
        async (first) => {
            const bases = await garrisoned();
            const { arrivesAt } = await bases.raider.attack(bases.host);
            state.now = addSeconds(arrivesAt, 5);

            await bases[first].view();

            expect(await waitingIds(state)).toEqual([]);
            for (const base of [bases.host, bases.ally, bases.raider]) {
                expect(await settledAt(state, base.id)).toEqual(arrivesAt);
            }
            await sameForAll(bases);
        }
    );

    it("meets the garrison that was there, though the defender moves it afterwards", async () => {
        const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0], units: 5 });
        const { arrivesAt } = await raider.attack(host);
        state.now = addSeconds(arrivesAt, 1);

        // The worker is stopped: nothing has landed the attack yet.
        expect((await host.defendWith(10)).statusCode).toBe(200);

        const [attacked] = await host.inbox();
        expect(attacked.payload.result).toMatchObject({ winner: "attacker", rounds: 0 });
        expect((await host.view()).units).toEqual({ "unit-a": 10 });
    });

    it("tells an ally whose base is saved while the landing commits", async () => {
        const bases = await garrisoned();
        const { arrivesAt } = await bases.raider.attack(bases.host);
        state.now = arrivesAt;

        let landing: Promise<unknown> | undefined;
        let saving: ReturnType<AttackPlayer["save"]> | undefined;
        await state.database.transaction(async (holder) => {
            // The fight is worked out and partly saved, and its reports wait.
            await holder.execute("lock table reports in share mode");
            landing = worker().processDue();
            await expectSessions(
                state.database,
                `wait_event_type = 'Lock' and query like 'insert into "reports"%'`,
                1
            );
            state.now = addSeconds(arrivesAt, 1);
            saving = (async () => bases.ally.save())();
            await expectSessions(
                state.database,
                `wait_event_type = 'Lock' and query like '%from "bases"%for update'`,
                1
            );
        });

        expect(await landing).toMatchObject({ applied: 1 });
        expect((await saving)?.statusCode).toBe(200);
        await sameForAll(bases);
    });

    it("counts troops that arrived just before it", async () => {
        const [host, ally, raider] = await players(
            { at: [0, 0], units: 0 },
            { at: [6, 0] },
            { at: [6, 1], units: 3 }
        );
        await allianceOf(host, ally);
        const { arrivesAt } = await ally.reinforce(host);
        const attack = await raider.attack(host);
        expect(attack.arrivesAt > arrivesAt).toBe(true);
        state.now = addSeconds(attack.arrivesAt, 60);

        expect(await worker().processDue()).toMatchObject({ applied: 2 });

        const attacked = await sameForAll({ host, ally, raider });
        expect(attacked.payload.result.winner).toBe("defender");
    });

    it("comes in order with another one on the same base, also at the same instant", async () => {
        const [host, first, second, third] = await players(
            { at: [6, 0], units: 4, defends: true },
            { at: [0, 0] },
            { at: [12, 0] },
            { at: [6, 7] }
        );
        const attacks = [
            { from: first, ...(await first.attack(host)) },
            { from: second, ...(await second.attack(host)) },
        ].toSorted((left, right) => (left.id < right.id ? -1 : 1));
        expect(attacks[0].arrivesAt).toEqual(attacks[1].arrivesAt);
        const last = await third.attack(host);
        state.now = addSeconds(last.arrivesAt, 60);

        // The one that landed last is asked for first.
        const { marches } = await third.view();

        const reports = (await host.inbox()).toReversed();
        expect(new Set(reports.slice(0, 2).map(({ id }) => id))).toEqual(
            new Set(attacks.map(({ id }) => id))
        );
        expect(reports[2].id).toBe(last.id);
        const lossesIn = async (id: string) =>
            reports.find((report) => report.id === id)!.payload.result.defenderLosses;
        // Only the first of them met the garrison.
        expect(await lossesIn(attacks[0].id)).toEqual({ "unit-a": 4 });
        expect(await lossesIn(attacks[1].id)).toEqual({});
        expect(marches[0].result).toEqual(reports[2].payload.result);
    });

    it("leaves two bases that attack each other their own results", async () => {
        const [east, west] = await players(
            { at: [0, 0], units: 8, defends: true },
            { at: [6, 0], units: 8, defends: true }
        );
        const there = await east.attack(west, 5);
        state.now = addSeconds(state.now, 20);
        const back = await west.attack(east, 5);
        state.now = addSeconds(back.arrivesAt, 600);
        expect(await worker().processDue()).toMatchObject({ applied: 2 });

        for (const [base, attacker, { id, arrivesAt }] of [
            [west, east, there],
            [east, west, back],
        ] as const) {
            const attacked = (await base.inbox()).find((report) => report.id === id)!;
            expect(attacked.at).toBe(arrivesAt.toISOString());
            const march = (await attacker.view()).marches.find((sent) => sent.id === id)!;
            expect(march.result).toEqual(attacked.payload.result);
        }
    });

    it("starts again when the garrison changes while it waits for its locks", async () => {
        const [host, early, late, raider] = await players(
            { at: [6, 0], units: 0 },
            { at: [0, 0] },
            { at: [6, 6] },
            { at: [30, 0], units: 3 }
        );
        await allianceOf(host, early, late);
        const left = await early.reinforce(host, 5);
        const { arrivesAt } = await raider.attack(host);
        const joined = await late.reinforce(host, 5);
        state.now = addSeconds(joined.arrivesAt, 1);
        await worker().processDue();
        const reached = joined.arrivesAt.toISOString();
        // As if it hadn't been stationed yet when the attack planned its locks.
        await state.database.execute(
            `update reinforcements set arrived = false where id = '${joined.id}'`
        );
        state.now = arrivesAt;

        const [pass] = await behindBaseLock(
            state.database,
            host.id,
            () => [worker().processDue()],
            () =>
                state.database.execute(`
                    update reinforcements set arrived = true where id = '${joined.id}';
                    update reinforcements
                    set recalled_at = '${reached}', returns_at = '${arrivesAt.toISOString()}'
                    where id = '${left.id}'
                `)
        );

        expect(pass).toMatchObject({ applied: 1, failures: [] });
        expect(await settledAt(state, late.id)).toEqual(arrivesAt);
        expect(await settledAt(state, early.id)).not.toEqual(arrivesAt);
        await sameForAll({ host, ally: late, raider });
        expect(await early.inbox()).toEqual([]);
    });

    it("comes after an attack on somebody else that changes a rally at its target's host", async () => {
        const [target, host, third, first, second, leader] = await players(
            { at: [6, 0], units: 5 },
            { at: [0, 0], units: 20, defends: true },
            { at: [0, 6], units: 0 },
            { at: [0, 12], units: 9 },
            { at: [12, 0], units: 1 },
            { at: [6, 6], units: 15 }
        );
        await allianceOf(host, target, third);
        await allianceOf(leader);
        await target.reinforce(host);
        const stationed = await host.reinforce(third, 15);
        state.now = stationed.arrivesAt;
        expect(await worker().processDue()).toMatchObject({ applied: 2 });
        const earlier = await first.attack(third);
        state.now = addSeconds(earlier.arrivesAt, -10);
        const rally = await leader.rally(host);
        // No worker runs, and a leave settles nobody: the host's troops are home for the rally
        // before anybody has worked out what they lost in the attack on the third.
        state.now = addMilliseconds(earlier.arrivesAt, 1);
        expect((await third.post("/leave")).statusCode).toBe(200);
        state.now = rally.arrivesAt;
        const attack = await second.attack(target);
        state.now = attack.arrivesAt;

        await target.view();

        const told = (await target.inbox()).find(({ payload }) => payload.attackId === rally.id)!;
        const attacked = (await host.inbox()).find(({ id }) => id === rally.id)!;
        expect(told.payload.lost).toEqual(attacked.payload.allyLosses[target.id]);
    });

    it("lands first when it falls due in the middle of a recall", async () => {
        const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0], units: 5 });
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
            const { id, arrivesAt } = await raider.attack(host, 1);
            state.now = arrivesAt;
            readsBefore = reads;
            const recalled = await raider.recallMarch(id, ticking);

            const { marches } = await raider.view();
            before = marches.find((march) => march.id === id)?.result?.outcome === "recalled";
            // Called back before it landed, or refused after: never turned back at the target.
            expect(recalled.statusCode, `after ${reads} reads`).toBe(before ? 200 : 409);
            const [march] = recalled.json<AttackBaseView>().marches?.slice(-1) ?? [];
            expect(!march || new Date(march.arrivesAt) < arrivesAt).toBe(true);
            state.now = addSeconds(arrivesAt, 600);
        }
    });
});

it.each(["host", "raider", "spy", "worker"] as const)(
    "a scout of the same instant sees what the fight left, asked for by the %s first",
    async (first) => {
        const [host, raider, spy] = await players(
            { at: [6, 0], units: 6, defends: true },
            { at: [0, 0] },
            { at: [12, 0] }
        );
        const { arrivesAt } = await raider.attack(host);
        expect(await spy.scout(host)).toEqual(arrivesAt);
        state.now = arrivesAt;

        if (first === "worker") {
            expect(await worker().processDue()).toMatchObject({ applied: 2, failures: [] });
        } else {
            await { host, raider, spy }[first].view();
        }

        const attacked = (await host.inbox()).find(({ type }) => type === "base.attacked")!;
        const [seen] = await spy.inbox();
        expect(seen.type).toBe("scout.report");
        const { beta } = attacked.payload.lost;
        expect(beta).toBeGreaterThan(0);
        expect(seen.payload.resources).toMatchObject({ beta: 1_000 - beta });
        expect(seen.payload.hasGarrison).toBe(false);
    }
);

/** The bases of a march and a rally of two on one base, all still at home. */
async function besieged() {
    const [host, ally, raider, leader, joiner] = await players(
        { at: [6, 0], units: 4, defends: true },
        { at: [0, 0], units: 6 },
        { at: [12, 0] },
        { at: [6, 6] },
        { at: [12, 6], units: 4 }
    );
    await allianceOf(host, ally);
    await allianceOf(leader, joiner);
    await ally.reinforce(host, 6);
    return { host, ally, raider, leader, joiner };
}

type Besieged = Awaited<ReturnType<typeof besieged>>;

/** A rally of the leader and the joiner, and the raider's march, `after` seconds behind it. */
async function rallyAndMarch({ host, raider, leader, joiner }: Besieged, after: number) {
    const rally = await leader.rally(host);
    const joined = await joiner.call("POST", `/rallies/${rally.id}/join`, {
        army: { "unit-a": 4 },
    });
    expect(joined.statusCode, joined.body).toBe(201);
    state.now = addSeconds(state.now, RALLY_WAIT_SECONDS + after);
    const march = await raider.attack(host);
    expect(march.arrivesAt).toEqual(addSeconds(rally.arrivesAt, after));
    return { rally, march };
}

const resultOf = async (base: AttackPlayer) => (await base.view()).marches[0].result;

describe("beside a rally on the same base", () => {
    const orders = [
        { when: "after the rally", after: 2, first: "rally" },
        { when: "before the rally", after: -2, first: "march" },
        { when: "at the same instant as the rally", after: 0, first: "lowest id" },
    ] as const;
    const readers = ["host", "ally", "raider", "leader", "joiner", "worker"] as const;

    it.each(orders.flatMap((order) => readers.map((reader) => ({ ...order, reader }))))(
        "a march that lands $when has everybody agree, read by the $reader first",
        async ({ after, first: order, reader }) => {
            const bases = await besieged();
            const { host, ally, raider, leader, joiner } = bases;
            const { rally, march } = await rallyAndMarch(bases, after);
            const first = order === "lowest id" ? (rally.id < march.id ? "rally" : "march") : order;
            state.now = addSeconds(state.now, 200);

            if (reader === "worker") {
                expect(await worker().processDue()).toMatchObject({ failures: [] });
            } else {
                await bases[reader].view();
            }

            const attacked = (await host.inbox()).filter(({ type }) => type === "base.attacked");
            expect(attacked).toHaveLength(2);
            const of = (id: string) => attacked.find((report) => report.id === id)!.payload;
            const later = first === "rally" ? of(march.id) : of(rally.id);
            const earlier = first === "rally" ? of(rally.id) : of(march.id);
            // The first of them left nobody to defend.
            expect(earlier.result.rounds).toBeGreaterThan(0);
            expect(later.result.rounds).toBe(0);

            expect(await resultOf(raider)).toEqual(of(march.id).result);
            const shares = [await resultOf(leader), await resultOf(joiner)];
            const lost: Record<string, number> = of(rally.id).lost;
            for (const [resourceId, amount] of Object.entries(lost)) {
                const taken = shares.map((share) => share?.loot?.[resourceId] ?? 0);
                expect(taken[0] + taken[1]).toBe(amount);
            }
            const fights = (await ally.inbox()).filter(({ type }) => type === "garrison.fought");
            expect(fights.map(({ payload }) => [payload.attackId, payload.lost])).toEqual(
                attacked
                    .filter(({ payload }) => payload.allyLosses)
                    .map(({ id, payload }) => [id, payload.allyLosses[ally.id]])
            );
            expect(fights).toHaveLength(1);
        }
    );
});

/** How far a server's clock is behind the one that has saved something before it. */
const BEHIND_MS = 2_000;

describe("with servers whose clocks differ", () => {
    it.each(["a recall", "an approval"])(
        "tells an ally stationed at the target how an attack ended after %s",
        async (change) => {
            const bases = await garrisoned();
            const { host, ally, raider } = bases;
            const allianceId = (await host.get()).json().alliance.id;
            const { id, arrivesAt } = await raider.attack(host);
            expect((await raider.post("/request", { allianceId })).statusCode).toBe(200);
            const behind = await server({ skewMs: -BEHIND_MS });

            state.now = addMilliseconds(arrivesAt, 1);
            expect((await ally.save()).statusCode).toBe(200);
            const changed =
                change === "a recall"
                    ? await raider.recallMarch(id, behind)
                    : await host.send("POST", "/approve", { baseId: raider.id }, behind);

            expect(changed.statusCode).toBe(change === "a recall" ? 409 : 200);
            state.now = addSeconds(arrivesAt, 60);
            await sameForAll(bases);
        }
    );

    it("ends alike for both sides when the target acts after it landed", async () => {
        const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0], units: 5 });
        const { arrivesAt } = await raider.attack(host);
        const behind = await server({ skewMs: -BEHIND_MS });
        state.now = addMilliseconds(arrivesAt, 1);
        expect((await raider.save()).statusCode).toBe(200);

        // By a clock that is behind, its troops are at home and defend just in time.
        expect((await host.defendWith(10, behind)).statusCode).toBe(200);

        state.now = addSeconds(arrivesAt, 60);
        const [attacked] = await host.inbox();
        expect((await raider.view()).marches[0].result).toEqual(attacked.payload.result);
        expect(attacked.payload.result.winner).toBe("attacker");
        // What the attacker carries is what the target lost.
        expect((await goods(host)) + attacked.payload.lost.beta).toBe(1_000);
    });
});

it("gives both sides one result when a new pack protects the target after the landing", async () => {
    const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0], units: 5 });
    const { arrivesAt } = await raider.attack(host);
    state.now = arrivesAt;
    expect((await raider.save()).statusCode).toBe(200);
    const shielding = await attackPack({ grants: { marches: 5, shield: 1 } });
    onTestFinished(() => removePack(shielding));

    const later = await server({ contentPackDir: shielding });

    state.now = addSeconds(arrivesAt, 60);
    const [attacked] = await host.inbox(later);
    expect(attacked.payload.result.outcome).toBe("fought");
    expect((await raider.view(later)).marches[0].result).toEqual(attacked.payload.result);
});

describe("called back", () => {
    it("before the landing, it is off the list and the target never hears of it", async () => {
        const { host, raider } = await garrisoned();
        const { id, arrivesAt } = await raider.attack(host);
        state.now = addSeconds(arrivesAt, -20);

        expect((await raider.recallMarch(id)).statusCode).toBe(200);

        expect(await waitingIds(state)).toEqual([]);
        expect(await attackRows()).toEqual([]);
        state.now = addSeconds(arrivesAt, 60);
        expect(await host.view()).toMatchObject({ incoming: [], units: { "unit-a": 3 } });
        expect(await host.inbox()).toEqual([]);
        expect(await raider.view()).toMatchObject({
            units: { "unit-a": 8 },
            marches: [{ id, result: { outcome: "recalled" } }],
        });
    });

    it("waits for whoever holds the target, which its arrival lists", async () => {
        const { host, raider } = await garrisoned();
        const { id, arrivesAt } = await raider.attack(host);
        state.now = addSeconds(arrivesAt, -20);

        const [recalled] = await behindBaseLock(state.database, host.id, () => [
            raider.recallMarch(id),
        ]);

        expect(recalled.statusCode).toBe(200);
        expect(await waitingIds(state)).toEqual([]);
    });

    it("at the very landing, it has landed", async () => {
        const { host, raider } = await garrisoned();
        const { id, arrivesAt } = await raider.attack(host);
        state.now = arrivesAt;

        const recalled = await raider.recallMarch(id);

        expect(recalled.json().error).toBe("MARCH_NOT_RECALLABLE");
        expect(await host.inbox()).toHaveLength(1);
    });
});

describe("an attack that can't be processed", () => {
    it.each(["after failing too often", "by an operator"])(
        "ends %s: the march walks home whole, the target keeps all, and both hear of it",
        async (how) => {
            const { host, ally, raider } = await garrisoned();
            const { id, arrivesAt } = await raider.attack(host);
            const before = [await goods(host), await goods(raider)];
            state.now = arrivesAt;

            if (how === "by an operator") {
                expect((await cancel(id)).statusCode).toBeLessThan(300);
            } else {
                const failing = worker([...ARRIVAL_KINDS.slice(0, 1), broken]);
                for (let tries = 1; tries < MAX_TRIES; tries++) {
                    expect(await failing.processDue()).toMatchObject({ applied: 0, ended: [] });
                    expect((await ally.call("GET", "")).statusCode).toBe(503);
                    state.now = (await listed(state, id))!.retryAt!;
                }
                expect((await failing.processDue()).ended).toMatchObject([{ id }]);
            }

            expect(await waitingIds(state)).toEqual([]);
            expect(await attackRows()).toEqual([]);
            expect(await endedArrivals(state)).toMatchObject([{ id }]);
            expect([await goods(host), await goods(raider)]).toEqual(before);
            const returned = {
                type: "attack.returned",
                at: arrivesAt.toISOString(),
                payload: { marchId: id, attackerBaseId: raider.id, targetBaseId: host.id },
            };
            expect(await host.inbox()).toMatchObject([returned]);
            expect(await ally.inbox()).toEqual([]);
            expect(await host.view()).toMatchObject({
                units: { "unit-a": 3 },
                incoming: [],
                garrison: [{ units: { "unit-a": 5 }, status: "stationed" }],
            });

            state.now = addSeconds(arrivesAt, 60);
            expect(await raider.view()).toMatchObject({
                units: { "unit-a": 8 },
                marches: [{ result: { outcome: "recalled" }, phase: "done" }],
            });
            expect(await raider.inbox()).toMatchObject([
                { type: "march.recalled", at: addSeconds(arrivesAt, 60).toISOString() },
                returned,
            ]);
        }
    );

    it.each(["somebody else's", "the attacker's own"])(
        "leaves no trace of its fight in what %s scout of that instant sees",
        async (whose) => {
            const [host, raider, other] = await players(
                { at: [6, 0], units: 6, defends: true },
                { at: [0, 0] },
                { at: [12, 0] }
            );
            const spy = whose === "somebody else's" ? other : raider;
            const { id, arrivesAt } = await raider.attack(host);
            expect(await spy.scout(host)).toEqual(arrivesAt);
            state.now = arrivesAt;

            expect((await cancel(id)).statusCode).toBeLessThan(300);

            const seen = (await spy.inbox()).find(({ type }) => type === "scout.report");
            expect(seen?.payload).toMatchObject({ resources: { beta: 1_000 }, hasGarrison: true });
        }
    );

    it("doesn't hold back an ally whose troops left before it, and are still on the way home", async () => {
        const { host, ally, raider, reinforcementId } = await garrisoned();
        const { arrivesAt } = await raider.attack(host);
        state.now = addSeconds(arrivesAt, -10);
        expect((await ally.recallTroops(reinforcementId)).statusCode).toBe(200);
        state.now = arrivesAt;
        await worker([...ARRIVAL_KINDS.slice(0, 1), broken]).processDue();

        expect((await ally.view()).reinforcing).toMatchObject([{ status: "returning" }]);

        expect((await host.call("GET", "")).statusCode).toBe(503);
    });

    it("holds back every base in it, and an ally that has left since", async () => {
        const { host, ally, raider } = await garrisoned();
        const { arrivesAt } = await raider.attack(host);
        state.now = arrivesAt;
        await worker([...ARRIVAL_KINDS.slice(0, 1), broken]).processDue();
        // A leave needs no base settled, so it goes through, and is dated after the landing.
        state.now = addMilliseconds(arrivesAt, 500);
        expect((await ally.post("/leave")).statusCode).toBe(200);

        for (const base of [host, ally, raider]) {
            const read = await base.call("GET", "");
            expect(read.json().error, read.body).toBe("ARRIVAL_PENDING");
        }

        state.now = addSeconds(arrivesAt, 5);
        expect(await worker().processDue()).toMatchObject({ applied: 1 });
        expect(await settledAt(state, ally.id)).toEqual(arrivesAt);
        await sameForAll({ host, ally, raider });
    });
});

describe("beside a server from before attacks were on the list", () => {
    it("lets that server send none", async () => {
        const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0] });

        // What it runs to send one.
        const sending = state.database.execute(`
            insert into base_attacks (march_id, defender_base_id, attacker_base_id, arrives_at,
                army, modifiers, load_percent)
            values (gen_random_uuid(), '${host.id}', '${raider.id}', now(), '{}', '[]', 0)
        `);

        await expect(sending).rejects.toMatchObject({ cause: { code: "23502" } });
    });

    it("leaves a march alone that it called back", async () => {
        const { host, raider } = await garrisoned();
        const { id, arrivesAt } = await raider.attack(host);
        const turned = addSeconds(arrivesAt, -20);
        // It removes the attack and saves the march, and knows no list.
        await state.database.execute(`
            delete from base_attacks where march_id = '${id}';
            update marches set result = '{"outcome":"recalled"}',
                arrives_at = '${turned.toISOString()}',
                returns_at = '${addSeconds(turned, 40).toISOString()}'
            where id = '${id}'
        `);
        state.now = arrivesAt;

        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect(await waitingIds(state)).toEqual([]);
        expect(await host.inbox()).toEqual([]);
        state.now = addSeconds(arrivesAt, 60);
        expect((await raider.view()).units).toEqual({ "unit-a": 8 });
    });

    it("gives the attacker the result of one that it landed for the target alone", async () => {
        const [host, raider] = await players({ at: [0, 0] }, { at: [6, 0], units: 5 });
        const { id, arrivesAt } = await raider.attack(host);
        // With another arrival of that very instant: it saved the loss and the result.
        const result = {
            outcome: "fought",
            winner: "attacker",
            rounds: 0,
            attackerLosses: { "unit-a": 0 },
            defenderLosses: {},
            loot: { beta: 100 },
        };
        await state.database.execute(`
            update base_attacks set result = '${JSON.stringify(result)}' where march_id = '${id}'
        `);
        state.now = arrivesAt;

        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect((await raider.view()).marches[0].result).toEqual(result);
        expect(await host.inbox()).toEqual([]);
        expect(await attackRows()).toEqual([]);
    });

    it("migrates with rallies on their way, but not while a march's attack isn't saved", async () => {
        const [host, leader, friend] = await players(
            { at: [0, 0] },
            { at: [6, 0] },
            { at: [12, 0] }
        );
        await allianceOf(leader, friend);
        await leader.rally(host, 5);
        const { id } = await leader.attack(host, 5);
        const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
        const file = (await readdir(drizzle)).find((name) =>
            name.endsWith("_attacks_on_time.sql")
        )!;
        const migration = await readFile(join(drizzle, file), "utf8");
        const migrate = () =>
            state.database.transaction((transaction) => transaction.execute(migration));
        // As it was before.
        await state.database.execute(`
            alter table base_attacks drop constraint base_attacks_deployment;
            alter table base_attacks drop column scheduled;
            alter table base_attacks add constraint base_attacks_deployment check (true);
            delete from arrivals
        `);
        const saveFor = (side: "target" | "attacker", saved: boolean) => {
            const result = saved ? `'{"outcome":"no-target"}'` : "null";
            return state.database.execute(
                side === "target"
                    ? `update base_attacks set result = ${result} where march_id = '${id}'`
                    : `update marches set result = ${result} where id = '${id}'`
            );
        };
        for (const [target, attacker] of [
            [false, false],
            [true, false],
            [false, true],
        ]) {
            await saveFor("target", target);
            await saveFor("attacker", attacker);
            await expect(migrate()).rejects.toMatchObject({
                cause: { message: expect.stringContaining("let no more be sent") },
            });
        }

        await saveFor("target", true);
        await migrate();

        const rows = await attackRows();
        expect(rows.map(({ rallyId, scheduled }) => [rallyId === null, scheduled])).toEqual(
            expect.arrayContaining([
                [true, true],
                [false, null],
            ])
        );
    });
});

describe("maintenance", () => {
    it.each([
        { ended: "just before", ms: -1, outcome: "fought" },
        { ended: "just after", ms: 1, outcome: "no-target" },
    ])(
        "keeps an alliance that ended $ended a late landing until it is done",
        async ({ ms, outcome }) => {
            const [host, raider, friend] = await players(
                { at: [0, 0] },
                { at: [6, 0], units: 5 },
                { at: [40, 0] }
            );
            const { arrivesAt } = await raider.attack(host);
            await allianceOf(host, friend, raider);
            await state.database.execute(`
                update alliance_memberships
                set left_at = '${addMilliseconds(arrivesAt, ms).toISOString()}'
                where base_id = '${raider.id}'
            `);
            // Long after, with every window frozen, the cooldown over and the base saved past it,
            // nothing but the attack keeps that stint from maintenance.
            const long = addSeconds(arrivesAt, 3 * 24 * 3600);
            await state.database
                .insert(schema.eventFreezeCursor)
                .values({ id: 1, frozenThrough: long });
            await state.database.execute(`
                update bases set resources_at = '${long.toISOString()}' where id = '${raider.id}'
            `);
            state.now = addSeconds(long, 60);
            await worker([broken]).processDue();
            const kept = outcome === "no-target";
            expect(await prune()).toMatchObject({ memberships: kept ? 0 : 1 });
            expect(await attackRows()).toHaveLength(1);

            state.now = addSeconds(state.now, 60);
            expect(await worker().processDue()).toMatchObject({ applied: 1 });

            expect((await raider.view()).marches[0].result).toMatchObject({ outcome });
            expect(await attackRows()).toEqual([]);
            // Once nothing waits any more, no stint is kept for it.
            state.now = addSeconds(state.now, 60);
            expect(await prune()).toMatchObject({ memberships: kept ? 1 : 0 });
        }
    );

    it.each(["host", "ally", "raider"] as const)(
        "deletes the account of the %s once an overdue attack has landed",
        async (side) => {
            const bases = await garrisoned();
            const { arrivesAt } = await bases.raider.attack(bases.host);
            const { headers } = bases[side];
            await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
            // Deletions wait for the clocks of other servers.
            state.now = addSeconds(arrivesAt, 30);

            expect(await prune()).toMatchObject({ deletedAccounts: 1, pendingBases: [] });

            expect(await waitingIds(state)).toEqual([]);
            const reports = await state.database.select().from(schema.reports);
            const types = reports.map(({ type }) => type);
            expect(types).toContain("base.attacked");
            expect(types).toContain("garrison.fought");
        }
    );
});
