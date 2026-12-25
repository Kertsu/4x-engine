import { randomUUID } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { attackArrivals, reinforcementArrivals, type ArrivalKind } from "@4x-engine/application";
import { addMilliseconds, addSeconds, MAX_TRIES, type Army } from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import {
    arrivalDatabase,
    endedArrivals,
    listed,
    settledAt,
    startWorker,
    waitingIds,
} from "./arrival-fixture.js";
import { copyFixturePack, fixturePack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

const KINDS = [reinforcementArrivals];

/** What every base starts a test with, and what it sends to an ally. */
const TROOPS = { "unit-a": 10 };
const SENT = { "unit-a": 3 };

let app: FastifyInstance;

/** A server without an arrivals worker, whose clock is `skewMs` ahead of the test's. */
async function server({ skewMs = 0, contentPackDir = fixturePack } = {}): Promise<FastifyInstance> {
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

/** Bases with TROOPS, each at the given place on a free part of the map. */
async function players(...places: Array<[x: number, y: number]>): Promise<Array<Player>> {
    const founded: Array<Player> = [];
    for (const [x, y] of places) {
        const player = await foundPlayer(app);
        await state.database.execute(`
            update bases set x = ${x}, y = ${y + 40}, units = '${JSON.stringify(TROOPS)}'
            where id = '${player.id}'
        `);
        founded.push(player);
    }
    return founded;
}

type Deployment = {
    id: string;
    units: Army;
    status: string;
    arrivesAt: string;
    returnsAt: string | null;
};

function post({ id, headers }: Player, path: string, payload: object = {}, on = app) {
    return on.inject({ method: "POST", url: `/bases/${id}${path}`, headers, payload });
}

async function view({ id, headers }: Player) {
    const response = await app.inject({ url: `/bases/${id}`, headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{
        units: Army;
        reinforcing: Array<Deployment>;
        garrison: Array<Deployment>;
    }>();
}

/** What the tests read of a report; the rest is compared as a whole. */
type Payload = { result?: object; allyLosses?: Record<string, Army>; lost?: Army };

async function reports({ id, headers }: Player) {
    const response = await app.inject({ url: `/bases/${id}/reports`, headers });
    expect(response.statusCode, response.body).toBe(200);
    return response
        .json<{ reports: Array<{ type: string; at: string; payload: Payload }> }>()
        .reports.filter(({ type }) => !type.startsWith("alliance."));
}

async function reinforce(sender: Player, host: Player) {
    const sent = await post(sender, "/reinforcements", { baseId: host.id, army: SENT });
    expect(sent.statusCode, sent.body).toBe(201);
    const { id, arrivesAt } = sent.json<{ reinforcing: Array<Deployment> }>().reinforcing.at(-1)!;
    return { id, sentAt: state.now, arrivesAt: new Date(arrivesAt) };
}

async function attack(attacker: Player, target: Player, army = TROOPS) {
    const sent = await post(attacker, "/marches", { baseId: target.id, army });
    expect(sent.statusCode, sent.body).toBe(201);
    const { id, arrivesAt } = sent
        .json<{ marches: Array<{ id: string; arrivesAt: string }> }>()
        .marches.at(-1)!;
    return { id, arrivesAt: new Date(arrivesAt) };
}

/** A deployment as it is saved. */
async function saved(id: string) {
    const rows = await state.database.select().from(schema.reinforcements);
    return rows.find((row) => row.id === id)!;
}

/** Two allies, a minute's walk apart, with troops of the first on their way to the second. */
async function underWay() {
    const [sender, host] = await players([6, 0], [0, 0]);
    await allianceOf(host, sender);
    return { sender, host, deployment: await reinforce(sender, host) };
}

/** The kind as a server has it, but whose arrivals always fail. */
const broken: ArrivalKind = {
    ...reinforcementArrivals,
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

/** A departure as a server of the version before makes it: it knows no list. */
async function departOnOldServer(member: Player, { id }: { id: string }, at: Date) {
    const { startedAt } = await saved(id);
    const returnsAt = addMilliseconds(at, at.getTime() - startedAt.getTime());
    await state.database.execute(`
        update alliance_memberships set left_at = '${at.toISOString()}'
        where base_id = '${member.id}';
        update reinforcements
        set recalled_at = '${at.toISOString()}', returns_at = '${returnsAt.toISOString()}'
        where id = '${id}'
    `);
}

describe("troops that arrive", () => {
    it("are stationed with nobody reading, on both sides at once, however late", async () => {
        const { sender, host, deployment } = await underWay();
        const worker = startWorker(state, KINDS);
        state.now = addMilliseconds(deployment.arrivesAt, -1);
        expect(await worker.processDue()).toMatchObject({ applied: 0 });
        expect((await view(host)).garrison).toMatchObject([{ status: "travelling" }]);

        state.now = addSeconds(deployment.arrivesAt, 300);
        expect(await worker.processDue()).toMatchObject({ applied: 1, failures: [] });

        expect(await saved(deployment.id)).toMatchObject({ arrived: true, recalledAt: null });
        expect(await settledAt(state, sender.id)).toEqual(deployment.arrivesAt);
        expect(await settledAt(state, host.id)).toEqual(deployment.arrivesAt);
        expect(await waitingIds(state)).toEqual([]);
        expect((await view(host)).garrison).toMatchObject([{ status: "stationed", units: SENT }]);
        expect((await view(sender)).reinforcing).toMatchObject([{ status: "stationed" }]);
        expect([await reports(sender), await reports(host)]).toEqual([[], []]);
    });

    it("are stationed in a garrison that has no room any more", async () => {
        const { sender, host, deployment } = await underWay();
        // A new pack takes the room away while they walk.
        const full = await copyFixturePack();
        onTestFinished(() => rm(full, { recursive: true, force: true }));
        const base = JSON.parse(await readFile(join(full, "base.json"), "utf8"));
        const grants = { marches: 1, garrisonCapacity: 0 };
        await writeFile(join(full, "base.json"), JSON.stringify({ ...base, grants }));
        app = await server({ contentPackDir: full });
        state.now = deployment.arrivesAt;

        expect((await view(host)).garrison).toMatchObject([{ status: "stationed" }]);

        expect((await view(sender)).reinforcing).toMatchObject([{ status: "stationed" }]);
        const more = await post(sender, "/reinforcements", { baseId: host.id, army: SENT });
        expect(more.statusCode).toBe(409);
    });

    it("are found by a request of either side when the worker is late", async () => {
        const { sender, host, deployment } = await underWay();
        state.now = addSeconds(deployment.arrivesAt, 5);

        expect((await view(sender)).reinforcing).toMatchObject([{ status: "stationed" }]);

        expect(await waitingIds(state)).toEqual([]);
        expect((await view(host)).garrison).toMatchObject([{ status: "stationed" }]);
    });

    it("count once in a fight that an ally of the host reads first", async () => {
        const [first, second, host, raider] = await players([6, 0], [12, 0], [0, 0], [40, 0]);
        await allianceOf(host, first, second);
        await reinforce(first, host);
        const late = await reinforce(second, host);
        const { arrivesAt } = await attack(raider, host);
        expect(arrivesAt > late.arrivesAt).toBe(true);
        state.now = arrivesAt;

        // Its settle replays the host, whose other ally is still on the list.
        const fought = await reports(first);

        expect(fought).toMatchObject([{ type: "garrison.fought" }]);
        const [attacked] = await reports(host);
        expect(Object.keys(attacked.payload.allyLosses!).toSorted()).toEqual(
            [first.id, second.id].toSorted()
        );
        expect(attacked.payload.allyLosses![first.id]).toEqual(fought[0].payload.lost);
        expect(await reports(second)).toHaveLength(1);
        expect(await waitingIds(state)).toEqual([]);
    });
});

/** Two allies of a host and an attacker, all as far from it: everything lands at once. */
async function allAtOnce() {
    const [host, first, second, raider] = await players([6, 0], [0, 0], [12, 0], [6, 6]);
    await allianceOf(host, first, second);
    const deployments = [await reinforce(first, host), await reinforce(second, host)];
    const { arrivesAt } = await attack(raider, host);
    expect(deployments.map((sent) => sent.arrivesAt)).toEqual([arrivesAt, arrivesAt]);
    return { host, first, second, raider, deployments, arrivesAt };
}

describe("at the same instant as an attack", () => {
    it.each(["host", "first", "second", "raider", "worker"] as const)(
        "every ally fights in it (%s first)",
        async (who) => {
            const { deployments, arrivesAt, ...bases } = await allAtOnce();
            const { host, first, second, raider } = bases;
            state.now = arrivesAt;

            if (who === "worker") {
                expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 2 });
            } else {
                await view(bases[who]);
            }

            const [attacked] = await reports(host);
            const allyLosses = attacked.payload.allyLosses!;
            expect(Object.keys(allyLosses).toSorted()).toEqual([first.id, second.id].toSorted());
            for (const [ally, { id }] of [
                [first, deployments[0]],
                [second, deployments[1]],
            ] as const) {
                expect(await reports(ally)).toMatchObject([
                    {
                        type: "garrison.fought",
                        at: arrivesAt.toISOString(),
                        payload: { reinforcementId: id, lost: allyLosses[ally.id] },
                    },
                ]);
            }
            const { marches } = (
                await app.inject({ url: `/bases/${raider.id}`, headers: raider.headers })
            ).json();
            expect(marches[0].result).toMatchObject({ outcome: "fought" });
            expect(await waitingIds(state)).toEqual([]);
        }
    );

    it.each(["ally", "host"] as const)(
        "those called back then by the %s have fought in it, for both sides",
        async (side) => {
            const [host, ally, raider] = await players([6, 0], [0, 0], [12, 0]);
            await allianceOf(host, ally);
            const { id, arrivesAt } = await reinforce(ally, host);
            // Few enough that some of the ally's troops are left to call back.
            expect((await attack(raider, host, { "unit-a": 2 })).arrivesAt).toEqual(arrivesAt);
            state.now = arrivesAt;

            const recalled = await post({ ally, host }[side], `/reinforcements/${id}/recall`);

            expect(recalled.statusCode, recalled.body).toBe(200);
            const [fought] = await reports(ally);
            const [attacked] = await reports(host);
            expect(fought.type).toBe("garrison.fought");
            expect(attacked.payload.allyLosses).toEqual({ [ally.id]: fought.payload.lost });
        }
    );

    it("those whose arrival is ended don't fight, and lose nobody", async () => {
        const [host, ally, raider] = await players([6, 0], [0, 0], [12, 0]);
        await allianceOf(host, ally);
        const { id, arrivesAt } = await reinforce(ally, host);
        expect((await attack(raider, host)).arrivesAt).toEqual(arrivesAt);
        state.now = arrivesAt;

        expect((await cancel(id)).statusCode).toBeLessThan(300);

        const [, attacked] = (await reports(host)).toSorted((left, right) =>
            right.type.localeCompare(left.type)
        );
        expect(attacked.type).toBe("base.attacked");
        expect(attacked.payload).not.toHaveProperty("allyLosses");
        expect((await reports(ally)).map(({ type }) => type)).toEqual(["reinforcement.returned"]);
        state.now = addSeconds(arrivesAt, 60);
        expect((await view(ally)).units).toEqual(TROOPS);
    });

    it("those whose arrival is ended don't fight for anybody, also when an attacker was saved first", async () => {
        const [host, ally, raider, friend] = await players([6, 0], [0, 0], [12, 0], [18, 0]);
        await allianceOf(host, ally);
        await allianceOf(raider, friend);
        // It grants a second march.
        expect((await post(raider, "/role", { roleId: "role-a" })).statusCode).toBe(200);
        const { id, arrivesAt } = await reinforce(ally, host);
        const other = await reinforce(raider, friend);
        const sent = await attack(raider, host, { "unit-a": 5 });
        expect([sent.arrivesAt, other.arrivesAt]).toEqual([arrivesAt, arrivesAt]);
        // The raider's own troops come first of the two, and settle it to that instant.
        const first = "00000000-0000-4000-8000-000000000000";
        await state.database.execute(`
            update arrivals set id = '${first}', detail_id = '${first}' where id = '${other.id}';
            update reinforcements set id = '${first}' where id = '${other.id}'
        `);
        const failing: ArrivalKind = {
            ...reinforcementArrivals,
            apply: (context) =>
                context.arrival.id === id
                    ? Promise.reject(new Error("told to fail"))
                    : reinforcementArrivals.apply(context),
        };
        state.now = arrivesAt;
        await startWorker(state, [failing, attackArrivals]).processDue();
        // The attack waits for the troops.
        expect(await waitingIds(state)).toEqual([id, sent.id].toSorted());

        expect((await cancel(id)).statusCode).toBeLessThan(300);

        const attacked = (await reports(host)).find(({ type }) => type === "base.attacked")!;
        expect(attacked.payload).not.toHaveProperty("allyLosses");
        const { marches } = (
            await app.inject({ url: `/bases/${raider.id}`, headers: raider.headers })
        ).json();
        expect(marches[0].result).toEqual(attacked.payload.result);
    });
});

describe("called back", () => {
    it.each([
        { side: "sender", when: "on the way", seconds: 20, home: 40, arrived: false },
        { side: "host", when: "on the way", seconds: 20, home: 40, arrived: false },
        {
            side: "sender",
            when: "at the instant they arrive",
            seconds: 60,
            home: 120,
            arrived: true,
        },
        { side: "host", when: "at the instant they arrive", seconds: 60, home: 120, arrived: true },
        { side: "host", when: "later", seconds: 100, home: 160, arrived: true },
    ] as const)(
        "by the $side $when, they walk home the way they came",
        async ({ side, seconds, home, arrived }) => {
            const { sender, host, deployment } = await underWay();
            const { id, sentAt } = deployment;
            state.now = addSeconds(sentAt, seconds);

            const recalled = await post({ sender, host }[side], `/reinforcements/${id}/recall`);

            expect(recalled.statusCode, recalled.body).toBe(200);
            expect(await waitingIds(state)).toEqual([]);
            expect(await saved(id)).toMatchObject({
                arrived,
                recalledAt: state.now,
                returnsAt: addSeconds(sentAt, home),
            });
            expect((await view(host)).garrison).toEqual([]);
            state.now = addSeconds(sentAt, home);
            expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 0 });
            expect(await view(sender)).toMatchObject({ units: TROOPS, reinforcing: [] });
        }
    );

    it("by a server whose clock is behind, once they have arrived, they turn when they arrived", async () => {
        const { sender, host, deployment } = await underWay();
        const { id, arrivesAt } = deployment;
        state.now = arrivesAt;
        await startWorker(state, KINDS).processDue();
        const behind = await server({ skewMs: -2_000 });

        const recalled = await post(host, `/reinforcements/${id}/recall`, {}, behind);

        expect(recalled.statusCode, recalled.body).toBe(200);
        expect(await saved(id)).toMatchObject({
            recalledAt: arrivesAt,
            returnsAt: addSeconds(arrivesAt, 60),
        });
        state.now = addSeconds(arrivesAt, 60);
        expect((await view(sender)).units).toEqual(TROOPS);
    });

    it.each([
        { how: "recall", when: "before they arrived", ms: -500 },
        { how: "recall", when: "after they arrived", ms: 500 },
        { how: "leave", when: "before they arrived", ms: -500 },
    ])(
        "by a $how through a clock $when, they keep the losses of a fight that is saved",
        async ({ how, ms }) => {
            const [host, ally, raider] = await players([6, 0], [0, 0], [12, 1]);
            await allianceOf(host, ally);
            const { id, arrivesAt } = await reinforce(ally, host);
            const fight = await attack(raider, host, { "unit-a": 2 });
            expect(fight.arrivesAt).toEqual(addSeconds(arrivesAt, 1));
            state.now = fight.arrivesAt;
            // Reading the quests settles the host and saves it.
            await app.inject({ url: `/bases/${host.id}/quests`, headers: host.headers });
            const behind = await server({ skewMs: ms - 1_000 });

            const path = how === "leave" ? "/alliance/leave" : `/reinforcements/${id}/recall`;
            expect((await post(ally, path, {}, behind)).statusCode).toBe(200);

            state.now = addSeconds(arrivesAt, 600);
            const [attacked] = await reports(host);
            const lost = attacked.payload.allyLosses[ally.id];
            expect(await reports(ally)).toMatchObject([
                { type: "garrison.fought", payload: { lost } },
            ]);
            expect((await view(ally)).units).toEqual({ "unit-a": 10 - lost["unit-a"] });
        }
    );

    it("while two servers and the host handle the arrival, they have one outcome", async () => {
        const { sender, host, deployment } = await underWay();
        state.now = deployment.arrivesAt;
        const workers = [startWorker(state, KINDS), startWorker(state, KINDS)];

        const [recalled, ...passes] = await behindBaseLock<unknown>(
            state.database,
            [sender.id, host.id].toSorted()[0],
            () => [
                post(sender, `/reinforcements/${deployment.id}/recall`).then(
                    ({ statusCode }) => statusCode
                ),
                ...workers.map((worker) => worker.processDue()),
            ]
        );

        expect(recalled).toBe(200);
        expect(passes).toMatchObject([{ failures: [] }, { failures: [] }]);
        expect(await waitingIds(state)).toEqual([]);
        expect(await saved(deployment.id)).toMatchObject({
            arrived: true,
            recalledAt: deployment.arrivesAt,
            returnsAt: addSeconds(deployment.arrivesAt, 60),
        });
    });
});

describe("when the alliance between them ends", () => {
    it.each([
        { change: "leave", seconds: 59, home: 118, arrived: false },
        { change: "leave", seconds: 60, home: 120, arrived: true },
        { change: "leave", seconds: 61, home: 121, arrived: true },
        { change: "kick", seconds: 59, home: 118, arrived: false },
        { change: "kick", seconds: 61, home: 121, arrived: true },
        { change: "disband", seconds: 59, home: 118, arrived: false },
        { change: "disband", seconds: 61, home: 121, arrived: true },
    ] as const)(
        "by a $change after $seconds of 60 seconds, the troops walk home",
        async ({ change, seconds, home, arrived }) => {
            const { sender, host, deployment } = await underWay();
            const { id, sentAt } = deployment;
            state.now = addSeconds(sentAt, seconds);

            // Nothing has processed the arrival, also when it is overdue.
            const changed = await (change === "leave" ? sender : host).post(
                `/${change}`,
                change === "kick" ? { baseId: sender.id } : undefined
            );

            expect(changed.statusCode, changed.body).toBe(200);
            expect(await waitingIds(state)).toEqual([]);
            expect(await saved(id)).toMatchObject({
                arrived,
                recalledAt: state.now,
                returnsAt: addSeconds(sentAt, home),
            });
            expect((await view(host)).garrison).toEqual([]);
            state.now = addSeconds(sentAt, home);
            expect(await view(sender)).toMatchObject({ units: TROOPS, reinforcing: [] });
        }
    );

    it("after a fight that came after their overdue arrival, they fought in it", async () => {
        const [sender, host, raider] = await players([6, 0], [0, 0], [20, 0]);
        await allianceOf(host, sender);
        await reinforce(sender, host);
        const { arrivesAt } = await attack(raider, host);
        state.now = addSeconds(arrivesAt, 1);

        expect((await sender.post("/leave")).statusCode).toBe(200);

        expect((await reports(host))[0].payload.allyLosses).toHaveProperty(sender.id);
        expect(await reports(sender)).toMatchObject([{ type: "garrison.fought" }]);
    });

    it.each(["sender", "host"] as const)(
        "by the deletion of the %s's account, on the way",
        async (side) => {
            const { sender, host, deployment } = await underWay();
            const { headers } = { sender, host }[side];
            await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
            // Deletions wait for the clocks of other servers.
            state.now = addSeconds(deployment.sentAt, 30);

            expect(await prune()).toMatchObject({ deletedAccounts: 1, pendingBases: [] });

            expect(await waitingIds(state)).toEqual([]);
            expect(await saved(deployment.id)).toMatchObject({
                arrived: false,
                recalledAt: state.now,
                returnsAt: addSeconds(deployment.sentAt, 60),
            });
            expect(await startWorker(state, KINDS).processDue()).toMatchObject({ failures: [] });
        }
    );
});

describe("an arrival that can't be processed", () => {
    it("ends with the troops walking home whole, and tells both sides", async () => {
        const { sender, host, deployment } = await underWay();
        const { id, arrivesAt } = deployment;
        const worker = startWorker(state, [broken]);
        state.now = arrivesAt;

        for (let tries = 1; tries < MAX_TRIES; tries++) {
            expect(await worker.processDue()).toMatchObject({ applied: 0, ended: [] });
            state.now = (await listed(state, id))!.retryAt!;
        }
        expect((await worker.processDue()).ended).toMatchObject([{ id }]);

        expect(await saved(id)).toMatchObject({
            recalledAt: arrivesAt,
            returnsAt: addSeconds(arrivesAt, 60),
            defences: [],
        });
        const report = {
            type: "reinforcement.returned",
            at: arrivesAt.toISOString(),
            payload: {
                reinforcementId: id,
                senderBaseId: sender.id,
                hostBaseId: host.id,
                units: SENT,
            },
        };
        expect(await reports(sender)).toMatchObject([report]);
        expect(await reports(host)).toMatchObject([report]);
        expect((await view(host)).garrison).toEqual([]);
        expect(await endedArrivals(state)).toMatchObject([{ id, how: "failed" }]);
        state.now = addSeconds(arrivesAt, 60);
        expect((await view(sender)).units).toEqual(TROOPS);
        // The pair is free again.
        await reinforce(sender, host);
    });

    it("doesn't hold up a kick, which sends the troops home", async () => {
        const { sender, host, deployment } = await underWay();
        state.now = deployment.arrivesAt;
        await startWorker(state, [broken]).processDue();
        const recall = `/reinforcements/${deployment.id}/recall`;
        expect((await post(host, recall)).statusCode).toBe(503);

        expect((await host.post("/kick", { baseId: sender.id })).statusCode).toBe(200);

        expect(await waitingIds(state)).toEqual([]);
        expect((await view(host)).garrison).toEqual([]);
    });

    it("frees its bases when its row is gone", async () => {
        const { sender, deployment } = await underWay();
        await state.database.delete(schema.reinforcements);
        state.now = deployment.arrivesAt;

        expect((await cancel(deployment.id)).statusCode).toBeLessThan(300);

        expect(await waitingIds(state)).toEqual([]);
        expect(await reports(sender)).toEqual([]);
    });
});

describe("beside a server from before reinforcements were on the list", () => {
    it("lets that server send no troops", async () => {
        const [sender, host] = await players([6, 0], [0, 0]);

        // What it runs to send them.
        const sending = state.database.execute(`
            insert into reinforcements
                (id, sender_base_id, host_base_id, army, modifiers, started_at, arrives_at)
            values ('${randomUUID()}', '${sender.id}', '${host.id}', '{}', '[]', now(), now())
        `);

        await expect(sending).rejects.toMatchObject({ cause: { code: "23502" } });
    });

    it("leaves troops alone that it called back on the way", async () => {
        const { sender, host, deployment } = await underWay();
        await departOnOldServer(sender, deployment, addSeconds(deployment.sentAt, 20));
        state.now = deployment.arrivesAt;

        expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 1 });

        expect(await saved(deployment.id)).toMatchObject({
            arrived: false,
            recalledAt: addSeconds(deployment.sentAt, 20),
        });
        expect((await view(host)).garrison).toEqual([]);
        expect((await view(sender)).units).toEqual(TROOPS);
        expect(await reports(sender)).toEqual([]);
    });

    it("has troops fight until it called them back after an overdue arrival", async () => {
        const [sender, host, raider] = await players([6, 0], [0, 0], [20, 0]);
        await allianceOf(host, sender);
        const deployment = await reinforce(sender, host);
        const { arrivesAt } = await attack(raider, host);
        await departOnOldServer(sender, deployment, addSeconds(arrivesAt, 1));
        state.now = addSeconds(arrivesAt, 2);

        expect((await reports(host))[0].payload.allyLosses).toHaveProperty(sender.id);
        expect(await saved(deployment.id)).toMatchObject({ arrived: true });
    });

    it.each([
        { ended: "just before", ms: -1, stationed: false },
        { ended: "just after", ms: 1, stationed: true },
    ])(
        "judges a late arrival by the alliance at its time, which ended $ended it",
        async ({ ms, stationed }) => {
            const { sender, host, deployment } = await underWay();
            const { id, arrivesAt } = deployment;
            // Only the membership ends: whatever ends it now takes the arrival along.
            await state.database.execute(`
                update alliance_memberships
                set left_at = '${addMilliseconds(arrivesAt, ms).toISOString()}'
                where base_id = '${sender.id}'
            `);
            // Long after, with every window frozen, the cooldown over and the base saved past it,
            // nothing but the arrival keeps that stint from maintenance.
            const long = addSeconds(arrivesAt, 3 * 24 * 3600);
            await state.database
                .insert(schema.eventFreezeCursor)
                .values({ id: 1, frozenThrough: long });
            await state.database.execute(`
                update bases set resources_at = '${long.toISOString()}' where id = '${sender.id}'
            `);
            state.now = addSeconds(long, 60);
            await startWorker(state, [broken]).processDue();
            // One that ended before the arrival says nothing about it, so it may go.
            expect(await prune()).toMatchObject({ memberships: stationed ? 0 : 1 });

            state.now = addSeconds(state.now, 60);
            expect(await startWorker(state, KINDS).processDue()).toMatchObject({ applied: 1 });

            expect(await saved(id)).toMatchObject({
                recalledAt: stationed ? null : arrivesAt,
                returnsAt: stationed ? null : addSeconds(arrivesAt, 60),
            });
            expect((await view(host)).garrison).toHaveLength(stationed ? 1 : 0);
            // Once nothing waits any more, no stint is kept for it.
            state.now = addSeconds(state.now, 60);
            expect(await prune()).toMatchObject({ memberships: stationed ? 1 : 0 });
        }
    );

    it("migrates with troops stationed or returning, but not while some are on their way", async () => {
        const [, sender, host] = await players([12, 0], [6, 0], [0, 0]);
        const drizzle = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
        const file = (await readdir(drizzle)).find((name) =>
            name.endsWith("_reinforcements_on_time.sql")
        )!;
        const migration = await readFile(join(drizzle, file), "utf8");
        const add = (arrivesIn: string, recalled: boolean) =>
            state.database.execute(`
                insert into reinforcements (id, sender_base_id, host_base_id, army, modifiers,
                    started_at, arrives_at, recalled_at, returns_at)
                values ('${randomUUID()}', '${sender.id}', '${host.id}', '{}', '[]',
                    now() - interval '1 hour', now() + interval '${arrivesIn}',
                    ${recalled ? "now(), now() + interval '1 hour'" : "null, null"})
            `);
        const migrate = () =>
            state.database.transaction((transaction) => transaction.execute(migration));
        await state.database.execute("alter table reinforcements drop column arrived");
        await add("-1 minute", false);
        await add("1 minute", true);
        await add("1 minute", false);

        await expect(migrate()).rejects.toMatchObject({
            cause: { message: expect.stringContaining("wait until no troops are on their way") },
        });

        await state.database.execute(
            "update reinforcements set arrives_at = now() where recalled_at is null"
        );
        await migrate();
        const rows = await state.database.select().from(schema.reinforcements);
        expect(rows.map(({ arrived }) => arrived)).toEqual([true, true, true]);
        await expect(add("1 minute", false)).rejects.toMatchObject({ cause: { code: "23502" } });
    });
});
