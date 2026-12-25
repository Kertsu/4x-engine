import { randomUUID } from "node:crypto";

import { transferArrivals, type ArrivalKind } from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    KEPT_REPORTS,
    MAX_TRIES,
    scoutArrival,
    transferArrival,
    type Amounts,
    type Scout,
    type Transfer,
} from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import {
    after,
    arrivalDatabase,
    endedArrivals,
    insertBases,
    listed,
    settledAt,
    start,
    startWorker,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import { fixturePack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { terminateSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

const KINDS = [transferArrivals];

/** A server without an arrivals worker, on the test's clock. */
async function server(): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: state.clock,
        adminToken: "admin",
        maintenanceToken: "maintenance",
        accountDeletionGraceDays: 0,
    });
    onTestFinished(() => app.close());

    return app;
}

async function player(app: FastifyInstance) {
    const { headers } = await createAccount(app, `player ${randomUUID().slice(0, 8)}`);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();

    return {
        id,
        headers,
        get: (path = "") => app.inject({ url: `/bases/${id}${path}`, headers }),
        post: (path: string, payload: object = {}) =>
            app.inject({ method: "POST", url: `/bases/${id}${path}`, headers, payload }),
    };
}

type Player = Awaited<ReturnType<typeof player>>;

const prune = (app: FastifyInstance) =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

/** A shipment under way, as a dispatch leaves it; what the sender paid is up to the test. */
async function ship(
    [fromBaseId, toBaseId]: [string, string],
    plan: Partial<Transfer> & { sent: Amounts }
): Promise<Transfer> {
    const transfer: Transfer = {
        id: randomUUID(),
        fromBaseId,
        toBaseId,
        delivered: plan.sent,
        sentAt: start,
        arrivesAt: after(30_000),
        ...plan,
    };
    await transaction(state, async ({ arrivals, bases, transfers }) => {
        await bases.lockByIds([fromBaseId, toBaseId]);
        await transfers.insert(transfer);
        await arrivals.add(transferArrival(transfer));
    });

    return transfer;
}

/** A scout on its way, as a send leaves it. */
async function scoutTo(
    [senderBaseId, targetBaseId]: [string, string],
    arrivesAt: Date
): Promise<Scout> {
    const scout: Scout = {
        id: randomUUID(),
        senderBaseId,
        targetBaseId,
        startedAt: start,
        arrivesAt,
        returnsAt: addSeconds(arrivesAt, 30),
        recalledAt: null,
    };
    await transaction(state, async ({ arrivals, bases, scouts }) => {
        await bases.lockByIds([senderBaseId, targetBaseId]);
        await scouts.insert(scout);
        await arrivals.add(scoutArrival(scout));
    });

    return scout;
}

const setBase = (id: string, values: { resources?: Amounts; debt?: Amounts }) =>
    state.database.execute(`
        update bases set resources = '${JSON.stringify(values.resources ?? {})}',
            debt = '${JSON.stringify(values.debt ?? {})}' where id = '${id}'
    `);

/** A base as it is saved. */
async function saved(id: string) {
    const base = await transaction(state, ({ bases }) => bases.findById(id));
    return base!;
}

/** Every report of a transfer in the database, by base, type and time. */
async function transferReports() {
    const { rows } = await state.database.execute<{ baseId: string; type: string; at: Date }>(`
        select base_id as "baseId", type, at, id, payload from reports
        where type like 'transfer.%' order by at, type
    `);
    return rows.map((row) => ({ ...row, at: new Date(row.at) }));
}

/** What the player's first report of this type says; reading it settles the base. */
async function reportOf({ get }: Player, type: string) {
    const response = await get("/reports");
    expect(response.statusCode, response.body).toBe(200);
    const { reports } = response.json<{
        reports: Array<{ type: string; payload: Record<string, unknown> }>;
    }>();
    return reports.find((report) => report.type === type)?.payload;
}

const shipmentsLeft = async () => (await state.database.select().from(schema.transfers)).length;

/** The kind as a server has it, but whose landings fail as long as `broken` says so. */
function breakable(broken: { now: boolean }): ArrivalKind {
    return {
        ...transferArrivals,
        async apply(context) {
            const landed = await transferArrivals.apply(context);
            if (broken.now) {
                throw new Error("told to fail");
            }
            return landed;
        },
    };
}

it("lands with nobody reading, both sides at once, dated its time however late", async () => {
    const [from, to] = await insertBases(state, 2);
    const transfer = await ship([from, to], {
        sent: { beta: 20 },
        delivered: { beta: 15 },
    });
    const worker = startWorker(state, KINDS);
    state.now = after(29_999);
    expect(await worker.processDue()).toMatchObject({ applied: 0 });

    state.now = after(300_000);
    expect(await worker.processDue()).toMatchObject({ applied: 1, failures: [] });

    expect((await saved(to)).resources).toEqual({ beta: 15 });
    const cargo = { transferId: transfer.id, fromBaseId: from, toBaseId: to };
    const report = {
        id: transfer.id,
        at: transfer.arrivesAt,
        payload: { ...cargo, delivered: { beta: 15 } },
    };
    expect(await transferReports()).toEqual([
        { ...report, baseId: to, type: "transfer.received" },
        { ...report, baseId: from, type: "transfer.sent" },
    ]);
    expect(await settledAt(state, from)).toEqual(transfer.arrivesAt);
    expect(await settledAt(state, to)).toEqual(transfer.arrivesAt);
    expect(await waitingIds(state)).toEqual([]);
    expect(await shipmentsLeft()).toBe(0);
});

it("lands two transfers to one base at the same instant in id order", async () => {
    const [to, ...senders] = await insertBases(state, 3);
    const ids = [randomUUID(), randomUUID()].toSorted();
    // The later id is sent first.
    await ship([senders[0], to], { id: ids[1], sent: { beta: 2 } });
    await ship([senders[1], to], { id: ids[0], sent: { beta: 1 } });
    const landed: Array<string> = [];
    const kind: ArrivalKind = {
        ...transferArrivals,
        apply(context) {
            landed.push(context.arrival.id);
            return transferArrivals.apply(context);
        },
    };

    expect(await startWorker(state, [kind]).processDue()).toMatchObject({ applied: 2 });

    expect(landed).toEqual(ids);
    expect((await saved(to)).resources).toEqual({ beta: 3 });
});

it("pays debt first, then fills the storage, and drops the rest", async () => {
    const [from, to] = await insertBases(state, 2);
    await setBase(to, { resources: { alpha: 0, beta: 990 }, debt: { alpha: 30, beta: 5 } });
    await ship([from, to], { sent: { alpha: 20, beta: 20 } });

    await startWorker(state, KINDS).processDue();

    const { resources, debt } = await saved(to);
    expect(resources).toEqual({ alpha: 0, beta: 1000 });
    expect(debt).toEqual({ alpha: 10 });
});

describe("once", () => {
    it("for a sender and a receiver acting at the landing moment, and two servers' workers", async () => {
        const app = await server();
        const [sender, receiver] = [await player(app), await player(app)];
        const before = (await saved(receiver.id)).resources.beta;
        const { arrivesAt } = await ship([sender.id, receiver.id], {
            arrivesAt: addSeconds(state.now, 30),
            sent: { beta: 20 },
        });
        state.now = arrivesAt;
        const workers = [startWorker(state, KINDS), startWorker(state, KINDS)];

        // All of them wait for the one lock before anything lands.
        const results = await behindBaseLock<number>(
            state.database,
            [sender.id, receiver.id].toSorted()[0],
            () => [
                ...workers.map(async (worker) => (await worker.processDue()).applied),
                ...[sender, receiver].map(
                    async ({ post }) => (await post("/reports/read", { all: true })).statusCode
                ),
            ]
        );

        expect(results.slice(2)).toEqual([200, 200]);
        expect((await receiver.get()).json().resources.beta.amount).toBe(before + 20);
        expect(await transferReports()).toHaveLength(2);
        expect(await waitingIds(state)).toEqual([]);
    });

    it("for two transfers in opposite directions at the same instant", async () => {
        const [left, right] = await insertBases(state, 2);
        await ship([left, right], { sent: { alpha: 5 } });
        await ship([right, left], { sent: { beta: 7 } });
        const workers = [startWorker(state, KINDS), startWorker(state, KINDS)];

        const passes = await behindBaseLock(state.database, left, () =>
            workers.map((worker) => worker.processDue())
        );

        expect(passes.map(({ applied }) => applied).reduce((sum, count) => sum + count)).toBe(2);
        expect(passes.flatMap(({ delayed, failures }) => [...delayed, ...failures])).toEqual([]);
        expect((await saved(left)).resources).toEqual({ beta: 7 });
        expect((await saved(right)).resources).toEqual({ alpha: 5 });
    });

    it("after the connection is lost in the middle of a landing", async () => {
        const [from, to] = await insertBases(state, 2);
        const { id } = await ship([from, to], { sent: { beta: 20 } });
        let crash = true;
        const kind: ArrivalKind = {
            ...transferArrivals,
            async apply(context) {
                const landed = await transferArrivals.apply(context);
                if (crash) {
                    crash = false;
                    const { arrivals } = context.repositories;
                    expect(await arrivals.findById(id)).not.toBeNull();
                    await terminateSessions(state.database, "query like '%\"arrivals\"%'");
                }
                return landed;
            },
        };
        const worker = startWorker(state, [kind]);

        await expect(worker.processDue()).rejects.toMatchObject({ code: "SERVER_BUSY" });
        expect((await saved(to)).resources).toEqual({});
        expect(await shipmentsLeft()).toBe(1);

        expect(await worker.processDue()).toMatchObject({ applied: 1 });
        expect((await saved(to)).resources).toEqual({ beta: 20 });
        expect(await transferReports()).toHaveLength(2);
    });

    it.each(["sender", "receiver"] as const)(
        "beside maintenance that deletes the %s's account",
        async (side) => {
            const app = await server();
            const [sender, receiver] = [await player(app), await player(app)];
            const before = (await saved(receiver.id)).resources.beta;
            await ship([sender.id, receiver.id], {
                arrivesAt: addSeconds(state.now, 30),
                sent: { beta: 20 },
            });
            const { id, headers } = side === "sender" ? sender : receiver;
            const asked = await app.inject({
                method: "POST",
                url: "/accounts/me/deletion",
                headers,
            });
            expect(asked.statusCode).toBe(201);
            state.now = addSeconds(state.now, 60);

            const [pass, pruned] = await behindBaseLock<unknown>(state.database, id, () => [
                startWorker(state, KINDS).processDue(),
                prune(app).then((response) => response.json()),
            ]);

            expect(pass).toMatchObject({ delayed: [], failures: [] });
            expect(pruned).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
            expect((await saved(receiver.id)).resources.beta).toBe(before + 20);
            expect(await transferReports()).toHaveLength(2);
        }
    );
});

it.each(["sender", "receiver"] as const)(
    "lands after the %s's account was deleted with the goods under way",
    async (side) => {
        const app = await server();
        const [sender, receiver] = [await player(app), await player(app)];
        const before = (await saved(receiver.id)).resources.beta;
        const { arrivesAt } = await ship([sender.id, receiver.id], {
            arrivesAt: addSeconds(state.now, 600),
            sent: { beta: 20 },
        });
        const { headers } = side === "sender" ? sender : receiver;
        await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
        state.now = addSeconds(state.now, 60);
        expect((await prune(app)).json()).toMatchObject({ deletedAccounts: 1, pendingBases: [] });
        expect(await shipmentsLeft()).toBe(1);

        state.now = arrivesAt;
        expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 1 });

        expect((await saved(receiver.id)).resources.beta).toBe(before + 20);
        expect((await transferReports()).map(({ at }) => at)).toEqual([arrivesAt, arrivesAt]);
    }
);

it("lands sixty at once, and the inbox shows the newest as after any others", async () => {
    const app = await server();
    const [sender, receiver] = [await player(app), await player(app)];
    const before = (await saved(receiver.id)).resources.beta;
    const landedAt: Array<Date> = [];
    for (let index = 0; index < 60; index++) {
        const arrivesAt = addMilliseconds(state.now, 1_000 + Math.floor(index / 2));
        await ship([sender.id, receiver.id], { arrivesAt, sent: { beta: 1 } });
        landedAt.push(arrivesAt);
    }
    state.now = addSeconds(state.now, 60);

    expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 60 });

    expect((await saved(receiver.id)).resources.beta).toBe(before + 60);
    expect(await transferReports()).toHaveLength(120);
    const { reports } = (await receiver.get("/reports")).json<{
        reports: Array<{ id: string; at: string }>;
    }>();
    expect(new Set(reports.map(({ id }) => id)).size).toBe(KEPT_REPORTS);
    expect(reports.map(({ at }) => at)).toEqual(
        landedAt
            .slice(-KEPT_REPORTS)
            .toReversed()
            .map((at) => at.toISOString())
    );
});

describe("at the same instant as something else", () => {
    it.each(["defender", "attacker"] as const)(
        "an attack comes first and can't take what the transfer brings (%s first)",
        async (first) => {
            const app = await server();
            const [attacker, defender, ally] = [
                await player(app),
                await player(app),
                await player(app),
            ];
            await setBase(defender.id, { resources: { alpha: 0, beta: 40 } });
            await state.database.execute(
                `update bases set units = '{"unit-a": 3}' where id = '${attacker.id}'`
            );
            const sent = await attacker.post("/marches", {
                baseId: defender.id,
                army: { "unit-a": 3 },
            });
            expect(sent.statusCode, sent.body).toBe(201);
            const [march] = sent.json<{ marches: Array<{ arrivesAt: string }> }>().marches;
            state.now = new Date(march.arrivesAt);
            await ship([ally.id, defender.id], { arrivesAt: state.now, sent: { beta: 200 } });

            const sides = { defender, attacker };
            await reportOf(sides[first], "any");
            const attacked = await reportOf(defender, "base.attacked");

            expect(attacked).toMatchObject({ result: { loot: { beta: 40 } } });
            const { marches } = (await attacker.get()).json();
            expect(marches[0].result).toMatchObject({ loot: { beta: 40 } });
            expect((await defender.get()).json().resources.beta.amount).toBe(200);
        }
    );

    it.each(["target", "scout", "ally"] as const)(
        "a scout comes after and sees what every transfer brought (%s first)",
        async (first) => {
            const app = await server();
            const [scout, target, ally] = [await player(app), await player(app), await player(app)];
            await setBase(target.id, { resources: { alpha: 0, beta: 40 } });
            const arrivesAt = addSeconds(state.now, 30);
            await scoutTo([scout.id, target.id], arrivesAt);
            for (const beta of [5, 7]) {
                await ship([ally.id, target.id], { arrivesAt, sent: { beta } });
            }
            state.now = addMilliseconds(arrivesAt, 10);

            const sides = { target, scout, ally };
            await reportOf(sides[first], "any");

            expect(await reportOf(scout, "scout.report")).toMatchObject({
                resources: { beta: 52 },
            });
            expect((await target.get()).json().resources.beta.amount).toBe(52);
        }
    );
});

describe("a transfer that can't land", () => {
    it("goes back in full after its last try, tax included, also to a full storage", async () => {
        const [from, to] = await insertBases(state, 2);
        await setBase(from, { resources: { alpha: 0, beta: 1000 } });
        const transfer = await ship([from, to], {
            sent: { alpha: 10, beta: 20 },
            delivered: { alpha: 7, beta: 15 },
        });
        const worker = startWorker(state, [breakable({ now: true })]);

        for (let tries = 1; tries < MAX_TRIES; tries++) {
            expect(await worker.processDue()).toMatchObject({ applied: 0, ended: [] });
            expect((await saved(from)).resources).toEqual({ alpha: 0, beta: 1000 });
            state.now = (await listed(state, transfer.id))!.retryAt!;
        }
        expect((await worker.processDue()).ended).toMatchObject([{ id: transfer.id }]);

        expect((await saved(from)).resources).toEqual({ alpha: 10, beta: 1020 });
        expect((await saved(to)).resources).toEqual({});
        const report = {
            id: transfer.id,
            type: "transfer.returned",
            at: transfer.arrivesAt,
            payload: {
                transferId: transfer.id,
                fromBaseId: from,
                toBaseId: to,
                returned: { alpha: 10, beta: 20 },
            },
        };
        const reports = await transferReports();
        expect(reports).toHaveLength(2);
        expect(reports).toEqual(
            expect.arrayContaining([
                { ...report, baseId: from },
                { ...report, baseId: to },
            ])
        );
        expect(await shipmentsLeft()).toBe(0);
        expect(await waitingIds(state)).toEqual([]);
        expect(await endedArrivals(state)).toMatchObject([
            { id: transfer.id, how: "failed", lastError: "Error: told to fail" },
        ]);
        // Nothing is left to try or to end again.
        state.now = addSeconds(state.now, 60);
        expect(await worker.processDue()).toMatchObject({ applied: 0, ended: [] });
        expect((await saved(from)).resources).toEqual({ alpha: 10, beta: 1020 });
    });

    it("goes back when an operator cancels it, also to a deleted account's base", async () => {
        const app = await server();
        const [sender, receiver] = [await player(app), await player(app)];
        const before = (await saved(sender.id)).resources.beta;
        const { headers } = sender;
        await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
        state.now = addSeconds(state.now, 60);
        expect((await prune(app)).json()).toMatchObject({ deletedAccounts: 1 });
        const { id } = await ship([sender.id, receiver.id], {
            arrivesAt: addSeconds(state.now, 1),
            sent: { beta: 20 },
            delivered: { beta: 15 },
        });
        state.now = addSeconds(state.now, 1);
        const cancel = () =>
            app.inject({
                method: "POST",
                url: `/admin/arrivals/${id}/cancel`,
                headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            });

        const cancelled = await cancel();

        expect(cancelled.statusCode, cancelled.body).toBeLessThan(300);
        expect((await cancel()).statusCode).toBe(404);
        expect((await saved(sender.id)).resources.beta).toBe(before + 20);
        expect((await transferReports()).map(({ type }) => type)).toEqual([
            "transfer.returned",
            "transfer.returned",
        ]);
        expect((await receiver.get("/transfers")).json()).toEqual({
            transfers: [],
            next: null,
            intakeLeft: null,
        });
    });

    it("isn't in the intel of a scout that arrives at the same instant", async () => {
        const app = await server();
        const [from, to, scout] = [await player(app), await player(app), await player(app)];
        await setBase(to.id, { resources: { alpha: 0, beta: 40 } });
        const arrivesAt = addSeconds(state.now, 30);
        await scoutTo([scout.id, to.id], arrivesAt);
        const { id } = await ship([from.id, to.id], { arrivesAt, sent: { beta: 100 } });
        state.now = arrivesAt;

        await startWorker(state, KINDS).cancel("operator", id);

        expect(await reportOf(scout, "scout.report")).toMatchObject({ resources: { beta: 40 } });
    });

    it("frees its bases when its row is gone", async () => {
        const [from, to] = await insertBases(state, 2);
        const { id } = await ship([from, to], { sent: { beta: 20 } });
        await state.database.delete(schema.transfers);
        const worker = startWorker(state, KINDS);

        await worker.cancel("operator", id);

        expect(await waitingIds(state)).toEqual([]);
        expect(await endedArrivals(state)).toMatchObject([{ id, how: "cancelled" }]);
        expect(await transferReports()).toEqual([]);
    });
});

describe("beside a server from before transfers were on the list", () => {
    it("lets that server neither send a shipment nor find one to land", async () => {
        const [from, to] = await insertBases(state, 2);
        await ship([from, to], { sent: { beta: 20 } });

        // What it runs to send, and to find what has reached a base.
        const sending = state.database.execute(`
            insert into transfers (id, from_base_id, to_base_id, sent, delivered, sent_at, arrives_at)
            values ('${randomUUID()}', '${from}', '${to}', '{}', '{}', now(), now())
        `);
        await expect(sending).rejects.toMatchObject({ cause: { code: "23502" } });
        const { rows } = await state.database.execute(
            `select id from transfers where to_base_id = '${to}' and arrives_at <= '2100-01-01'`
        );
        expect(rows).toEqual([]);
    });

    it("lands once on a base that such a server saved past the landing", async () => {
        const [from, to] = await insertBases(state, 2);
        const { arrivesAt } = await ship([from, to], { sent: { beta: 20 } });
        const later = addSeconds(arrivesAt, 20);
        await state.database.execute(
            `update bases set resources_at = '${later.toISOString()}', resources = '{"beta": 1}'
            where id = '${to}'`
        );

        expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 1 });

        expect((await saved(to)).resources).toEqual({ beta: 21 });
        expect(await settledAt(state, to)).toEqual(later);
        expect((await transferReports()).map(({ at }) => at)).toEqual([arrivesAt, arrivesAt]);
    });
});
