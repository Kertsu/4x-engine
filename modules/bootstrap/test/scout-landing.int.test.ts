import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ARRIVAL_KINDS, scoutArrivals, type ArrivalKind } from "@4x-engine/application";
import { addMilliseconds, addSeconds, MAX_TRIES } from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { allianceOf, withoutJoins } from "./alliance-players.js";
import {
    arrivalDatabase,
    endedArrivals,
    listed,
    settledAt,
    startWorker,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import { attackPack, attackPlayer, removePack, type AttackPlayer } from "./attack-players.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    // Scouts walk as fast as marches: 6 tiles a minute.
    packDir = await attackPack({
        scoutSpeed: 360,
        grants: { marches: 5, garrisonCapacity: 20, scouts: 2, scoutDetail: 2 },
    });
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
        pruneMarginMs: 5_000,
        accountDeletionGraceDays: 0,
    });
    onTestFinished(() => started.close());
    return started;
}

beforeEach(async () => {
    app = await server();
});

/** Bases in a row, each a minute's walk from the next, with `units` of theirs at home. */
async function players(...units: Array<number>): Promise<Array<AttackPlayer>> {
    const founded: Array<AttackPlayer> = [];
    for (const [index, count] of units.entries()) {
        founded.push(
            await attackPlayer(app, state, {
                at: [6 * index, 0],
                units: count,
                defends: count > 0,
            })
        );
    }
    return founded;
}

const worker = (kinds: ReadonlyArray<ArrivalKind> = ARRIVAL_KINDS) =>
    startWorker(state, kinds, { pack: loadContentPack(packDir) });

const broken: ArrivalKind = {
    ...scoutArrivals,
    apply: () => Promise.reject(new Error("told to fail")),
};
const KINDS_BROKEN = [...ARRIVAL_KINDS.filter(({ kind }) => kind !== scoutArrivals.kind), broken];

/** Sends a scout; returns it as its sender lists it, with the time it lands. */
async function scoutFrom(sender: AttackPlayer, target: AttackPlayer) {
    const arrivesAt = await sender.scout(target);
    const listedNow = (await sender.call("GET", "/scouts")).json<{
        scouts: Array<{ id: string; targetBaseId: string; returnsAt: string }>;
    }>();
    const { id, returnsAt } = listedNow.scouts.find((trip) => trip.targetBaseId === target.id)!;
    return { id, arrivesAt, returnsAt: new Date(returnsAt) };
}

const recall = (sender: AttackPlayer, id: string, on = app) =>
    sender.call("POST", `/scouts/${id}/recall`, {}, on);

const operate = (path: string, token: string) =>
    app.inject({
        method: "POST",
        url: path,
        headers: { authorization: `Bearer ${token}`, "x-admin-actor": "operator" },
    });
const cancel = (id: string) => operate(`/admin/arrivals/${id}/cancel`, "admin");
const prune = async () => (await operate("/maintenance/prune", "maintenance")).json();

/** Every report about scouts in the database, by time, type and base. */
async function scoutReports() {
    const reports = await state.database.select().from(schema.reports);
    return reports
        .filter(({ type }) => type.startsWith("scout.") || type === "base.scouted")
        .map(({ baseId, type, at }) => ({ baseId, type, at }))
        .toSorted((left, right) => left.type.localeCompare(right.type));
}

const seenBy = async (sender: AttackPlayer) =>
    (await sender.inbox()).find(({ type }) => type === "scout.report")?.payload;

describe("a scout that lands", () => {
    it("is saved for both sides at once with nobody reading, however late", async () => {
        const [spy, target] = await players(0, 3);
        const { id, arrivesAt, returnsAt } = await scoutFrom(spy, target);
        expect(await waitingIds(state)).toEqual([id]);
        state.now = addMilliseconds(arrivesAt, -1);
        expect(await worker().processDue()).toMatchObject({ applied: 0 });

        state.now = addSeconds(arrivesAt, 300);
        expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

        expect(await waitingIds(state)).toEqual([]);
        expect(await settledAt(state, spy.id)).toEqual(arrivesAt);
        expect(await settledAt(state, target.id)).toEqual(arrivesAt);
        expect(await scoutReports()).toEqual([
            { baseId: target.id, type: "base.scouted", at: arrivesAt },
            { baseId: spy.id, type: "scout.report", at: arrivesAt },
        ]);
        expect(await seenBy(spy)).toMatchObject({
            level: 2,
            garrison: { own: { "unit-a": 3 }, allies: {} },
        });
        expect(returnsAt).toEqual(addSeconds(arrivesAt, 60));
    });

    it("reads what was there then, and not what came later", async () => {
        const [spy, target] = await players(0, 3);
        const { arrivesAt } = await scoutFrom(spy, target);
        // Nobody is saved past the landing, so the change comes after it, whoever asks first.
        state.now = addSeconds(arrivesAt, 10);
        expect((await target.defendWith(1)).statusCode).toBe(200);

        expect(await seenBy(spy)).toMatchObject({ garrison: { own: { "unit-a": 3 } } });
    });

    it.each([true, false])(
        "judges the alliance of its time however late, also after maintenance (ended since: %s)",
        async (endedSince) => {
            const [spy, target] = await players(0, 3);
            const { arrivesAt } = await scoutFrom(spy, target);
            state.now = addSeconds(arrivesAt, endedSince ? -30 : 10);
            await allianceOf(spy, target);
            if (endedSince) {
                state.now = addSeconds(arrivesAt, 10);
                expect((await target.post("/leave")).statusCode).toBe(200);
            }
            state.now = addSeconds(arrivesAt, 3600);
            expect(await prune()).toMatchObject({ scouts: 0, memberships: 0 });

            expect(await worker().processDue()).toMatchObject({ applied: 1, failures: [] });

            const [seen] = withoutJoins(await spy.inbox());
            expect(seen).toMatchObject(
                endedSince
                    ? { type: "scout.blocked", payload: { reason: "allied" } }
                    : { type: "scout.report" }
            );
            state.now = addSeconds(state.now, 3600);
            expect(await prune()).toMatchObject({ scouts: 1 });
        }
    );

    it("holds up nobody at the target before it is there", async () => {
        const [spy, target, far] = await players(0, 3, 0);
        await scoutFrom(spy, target);
        await scoutFrom(target, far);

        // Before, a save of one took the locks of all three.
        const locked = await transaction(state, ({ bases }) => bases.lockByIds([spy.id]));

        expect([...locked.keys()]).toEqual([spy.id]);
    });

    it("doesn't affect others that land together", async () => {
        const [first, second, third] = await players(1, 2, 3);
        const { arrivesAt } = await scoutFrom(first, second);
        await scoutFrom(second, first);
        await scoutFrom(third, second);
        await scoutFrom(second, third);
        state.now = arrivesAt;

        expect(await worker().processDue()).toMatchObject({ applied: 4, failures: [] });

        expect(await scoutReports()).toHaveLength(8);
        for (const [sender, target, units] of [
            [first, second, 2],
            [third, second, 2],
        ] as const) {
            expect(await seenBy(sender), target.id).toMatchObject({
                resources: { beta: 1_000 },
                garrison: { own: { "unit-a": units }, allies: {} },
            });
        }
    });

    it.each(["arrive", "are cancelled"])(
        "tells of troops of that instant only if they %s",
        async (outcome) => {
            const [host, ally, spy] = await players(0, 0, 0);
            await state.database.execute(
                `update bases set units = '{"unit-a": 5}' where id = '${ally.id}'`
            );
            await allianceOf(host, ally);
            // The spy is two walks away.
            const { arrivesAt } = await scoutFrom(spy, host);
            state.now = addSeconds(state.now, 60);
            const troops = await ally.reinforce(host, 5);
            expect(troops.arrivesAt).toEqual(arrivesAt);
            state.now = arrivesAt;

            if (outcome === "are cancelled") {
                expect((await cancel(troops.id)).statusCode).toBeLessThan(300);
            }

            const allies = outcome === "arrive" ? { [ally.id]: { "unit-a": 5 } } : {};
            expect(await seenBy(spy)).toMatchObject({
                hasGarrison: outcome === "arrive",
                garrison: { own: {}, allies },
            });
        }
    );
});

describe("a recall", () => {
    it("before the landing takes it off the list, and the target never hears of it", async () => {
        const [spy, target] = await players(0, 0);
        const { id, arrivesAt } = await scoutFrom(spy, target);
        state.now = addSeconds(arrivesAt, -20);

        const [recalled] = await behindBaseLock(state.database, target.id, () => [recall(spy, id)]);

        expect(recalled.statusCode).toBe(200);
        expect(await waitingIds(state)).toEqual([]);
        state.now = addSeconds(arrivesAt, 60);
        await Promise.all([spy.save(), target.save()]);
        expect(await scoutReports()).toEqual([]);
        expect(await prune()).toMatchObject({ scouts: 1 });
    });

    it("at the very landing comes too late", async () => {
        const [spy, target] = await players(0, 0);
        const { id, arrivesAt } = await scoutFrom(spy, target);
        state.now = arrivesAt;

        expect((await recall(spy, id)).json().error).toBe("SCOUT_NOT_RECALLABLE");

        expect(await scoutReports()).toHaveLength(2);
    });

    it("on a server whose clock is behind a landing comes too late", async () => {
        const [spy, target] = await players(0, 0);
        const { id, arrivesAt } = await scoutFrom(spy, target);
        const ahead = await server(2_000);
        state.now = addMilliseconds(arrivesAt, -1_000);
        expect((await target.call("GET", "", undefined, ahead)).statusCode).toBe(200);
        expect(await waitingIds(state)).toEqual([]);

        expect((await recall(spy, id)).json().error).toBe("SCOUT_NOT_RECALLABLE");

        expect(await scoutReports()).toHaveLength(2);
    });

    it("racing the worker leaves either a recall or a landing", async () => {
        const [spy, target] = await players(0, 0);
        const { id, arrivesAt } = await scoutFrom(spy, target);
        const behind = await server(-1_000);
        state.now = arrivesAt;

        const [recalled, applied] = await behindBaseLock(state.database, target.id, () => [
            recall(spy, id, behind).then(({ statusCode }) => statusCode),
            worker()
                .processDue()
                .then((pass) => pass.applied),
        ]);

        const isRecalled = recalled === 200;
        expect([recalled, applied]).toEqual(isRecalled ? [200, 0] : [409, 1]);
        expect(await scoutReports()).toHaveLength(isRecalled ? 0 : 2);
        expect(await waitingIds(state)).toEqual([]);
    });
});

describe("a scout that can't land", () => {
    it.each(["after failing too often", "by an operator"])(
        "walks home without intel %s: its sender hears of it and the target doesn't",
        async (how) => {
            const [spy, target] = await players(0, 3);
            const { id, arrivesAt, returnsAt } = await scoutFrom(spy, target);
            state.now = arrivesAt;

            if (how === "by an operator") {
                expect((await cancel(id)).statusCode).toBeLessThan(300);
            } else {
                const failing = worker(KINDS_BROKEN);
                for (let tries = 1; tries < MAX_TRIES; tries++) {
                    expect(await failing.processDue()).toMatchObject({ applied: 0, ended: [] });
                    expect((await target.call("GET", "")).statusCode).toBe(503);
                    state.now = (await listed(state, id))!.retryAt!;
                }
                expect((await failing.processDue()).ended).toMatchObject([{ id }]);
            }

            expect(await waitingIds(state)).toEqual([]);
            expect(await endedArrivals(state)).toMatchObject([{ id }]);
            expect(await target.inbox()).toEqual([]);
            expect(await spy.inbox()).toMatchObject([
                {
                    type: "scout.returned",
                    at: arrivesAt.toISOString(),
                    payload: { scoutId: id, targetBaseId: target.id },
                },
            ]);
            expect((await recall(spy, id)).json().error).toBe("SCOUT_NOT_RECALLABLE");
            // Its slot is taken until it is home.
            const out = async () => (await spy.call("GET", "/scouts")).json().scouts.length;
            state.now = addMilliseconds(returnsAt, -1);
            expect(await out()).toBe(1);
            state.now = returnsAt;
            expect(await out()).toBe(0);
        }
    );

    it("frees its bases when its row is gone", async () => {
        const [spy, target] = await players(0, 0);
        const { id, arrivesAt } = await scoutFrom(spy, target);
        await state.database.delete(schema.scouts);
        state.now = arrivesAt;

        expect((await cancel(id)).statusCode).toBeLessThan(300);

        expect(await waitingIds(state)).toEqual([]);
        expect(await scoutReports()).toEqual([]);
    });
});

describe("beside a server from before scouts were on the list", () => {
    it("lets that server send none", async () => {
        const [spy, target] = await players(0, 0);

        // What it runs to send one.
        const sending = state.database.execute(`
            insert into scouts (id, sender_base_id, target_base_id, started_at, arrives_at, returns_at)
            values (gen_random_uuid(), '${spy.id}', '${target.id}', now(), now(), now())
        `);

        await expect(sending).rejects.toMatchObject({ cause: { code: "23502" } });
    });

    it("shows that server none to land, list, prune or lock bases for", async () => {
        const [spy, target] = await players(0, 0);
        const { arrivesAt } = await scoutFrom(spy, target);
        state.now = arrivesAt;

        const found = await state.database.execute(`
            select from scouts where (recalled_at is null and arrives_at > '-infinity')
                or returns_at > '-infinity' or returns_at < 'infinity'
                or (recalled_at is null and result is null)
        `);

        expect(found.rows).toEqual([]);
        expect(await worker().processDue()).toMatchObject({ applied: 1 });
        expect(await scoutReports()).toHaveLength(2);
    });

    it("migrates only once that server has no scout left", async () => {
        const [spy, target] = await players(0, 0);
        await scoutFrom(spy, target);
        const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
        const file = (await readdir(drizzle)).find((name) => name.endsWith("_scouts_on_time.sql"))!;
        const migration = await readFile(join(drizzle, file), "utf8");
        const migrate = () => state.database.transaction((work) => work.execute(migration));
        // As it was before.
        await state.database.execute(`
            drop index scouts_sender_home_at_idx;
            drop index scouts_home_at_idx;
            update scouts set arrives_at = lands_at, returns_at = home_at;
            alter table scouts drop column lands_at, drop column home_at,
                alter column arrives_at set not null, alter column returns_at set not null;
            create index scouts_sender_arrives_at_idx on scouts (sender_base_id, arrives_at);
            create index scouts_target_arrives_at_idx on scouts (target_base_id, arrives_at);
            create index scouts_returns_at_idx on scouts (returns_at);
            delete from arrivals
        `);

        await expect(migrate()).rejects.toMatchObject({
            cause: { message: expect.stringContaining("let no more be sent") },
        });
        await state.database.execute("delete from scouts");
        await migrate();

        await scoutFrom(spy, target);
        expect(await waitingIds(state)).toHaveLength(1);
    });
});
