import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { recallReinforcement, settle, startReinforcement, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { copyFixturePack } from "./content-packs.js";
import { behindBaseLock, expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const troops = { "unit-a": 10 };
const army = { "unit-a": 3 };
const pruneMarginMs = 5_000;
let now = new Date("2026-01-01T00:00:00Z");
const clock = { now: () => now };
let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance;
let pack: ContentPack;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    const directory = await copyFixturePack();
    try {
        const basePath = join(directory, "base.json");
        const settings = JSON.parse(await readFile(basePath, "utf8"));
        await writeFile(
            basePath,
            JSON.stringify({
                ...settings,
                grants: { marches: 2, marchSize: 5, garrisonCapacity: 6 },
            })
        );
        pack = loadContentPack(directory);
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock,
            maintenanceToken: "maintenance",
            pruneMarginMs,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await container?.stop();
});

async function player() {
    const account = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    const headers = { authorization: `Bearer ${account.json().token}` };
    const created = await app.inject({ method: "POST", url: "/bases", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, units: troops });
    });
    return { id, headers, url: `/bases/${id}` };
}

const stored = (id: string) => transactions.run(async ({ bases }) => (await bases.findById(id))!);
const prune = () =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

type Player = Awaited<ReturnType<typeof player>>;
type Deployment = { id: string; arrivesAt: string; returnsAt: string | null };

const send = (sender: Player, hostId: string, units = army) =>
    app.inject({
        method: "POST",
        url: `${sender.url}/reinforcements`,
        headers: sender.headers,
        payload: { baseId: hostId, army: units },
    });
const recall = (actor: Player, id: string) =>
    app.inject({
        method: "POST",
        url: `${actor.url}/reinforcements/${id}/recall`,
        headers: actor.headers,
    });
const leave = (member: Player) =>
    app.inject({ method: "POST", url: `${member.url}/alliance/leave`, headers: member.headers });
const view = async (owner: Player) =>
    (await app.inject({ method: "GET", url: owner.url, headers: owner.headers })).json();

async function ally(leader: Player, ...members: Array<Player>) {
    const created = await app.inject({
        method: "POST",
        url: `${leader.url}/alliance`,
        headers: leader.headers,
        payload: { name: `allies-${leader.id}` },
    });
    expect(created.statusCode).toBe(201);
    const { id: allianceId } = created.json<{ id: string }>();
    for (const member of members) {
        await app.inject({
            method: "POST",
            url: `${member.url}/alliance/request`,
            headers: member.headers,
            payload: { allianceId },
        });
        const approved = await app.inject({
            method: "POST",
            url: `${leader.url}/alliance/approve`,
            headers: leader.headers,
            payload: { baseId: member.id },
        });
        expect(approved.statusCode).toBe(200);
    }
}

async function deploy(sender: Player, host: Player): Promise<Deployment> {
    const response = await send(sender, host.id);
    expect(response.statusCode).toBe(201);
    return response.json<{ reinforcing: Array<Deployment> }>().reinforcing.at(-1)!;
}

it("locks base sets in ascending order, ignoring missing and repeated ids", async () => {
    const [lowerId, higherId] = [(await player()).id, (await player()).id].toSorted();
    const lock = () => [
        transactions.run(({ bases }) =>
            bases.lockByIds([higherId, lowerId, higherId, randomUUID()])
        ),
    ];
    await behindBaseLock(database.db, lowerId, lock, (bases) => bases.findByIdForUpdate(higherId));
    await behindBaseLock(database.db, higherId, lock);
});

it("locks the defender before a higher-id attacker", async () => {
    const [defender, attacker] = [await player(), await player()].toSorted((left, right) =>
        left.id.localeCompare(right.id)
    );
    const [response] = await behindBaseLock(
        database.db,
        defender.id,
        () => [
            app.inject({
                method: "POST",
                url: `${attacker.url}/marches`,
                headers: attacker.headers,
                payload: { baseId: defender.id, army },
            }),
        ],
        (bases) => bases.findByIdForUpdate(attacker.id)
    );
    expect(response.statusCode).toBe(201);
});

it("keeps a recalled row until the sender has saved its return and the margin has passed", async () => {
    const sender = await player();
    const host = await player();
    const id = randomUUID();
    await transactions.runAlone(async (repositories) => {
        const sending = (await repositories.bases.findByIdForUpdate(sender.id))!;
        const hosting = (await repositories.bases.findById(host.id))!;
        const sent = startReinforcement(
            pack,
            sending,
            { id, host: hosting, allied: true },
            army,
            now
        );
        await repositories.reinforcements.insert(sent.reinforcement);
        await repositories.bases.update(sent.base);
    });

    const [row] = (await stored(host.id)).reinforcements;
    const recalled = recallReinforcement(row, row.arrivesAt);
    await transactions.runAlone(({ reinforcements }) => reinforcements.recall(recalled));
    // The host keeps loading it until it saves past the recall: it may replay landings before.
    expect((await stored(host.id)).reinforcements).toEqual([recalled]);
    expect((await stored(sender.id)).reinforcements).toEqual([recalled]);

    now = recalled.recall.returnsAt;
    const loaded = await stored(sender.id);
    expect(loaded.units).toEqual({ "unit-a": 7 });
    expect(settle(pack, loaded, now).units).toEqual(troops);
    expect((await prune()).json().reinforcements).toBe(0);

    now = new Date(now.getTime() + pruneMarginMs + 1);
    expect(await transactions.runAlone(({ reinforcements }) => reinforcements.prune(now))).toBe(0);
    expect((await prune()).json().reinforcements).toBe(1);
    expect((await stored(sender.id)).units).toEqual(troops);
    expect((await stored(host.id)).reinforcements).toEqual([]);
    expect(await transactions.run(({ reinforcements }) => reinforcements.findById(id))).toBeNull();
});

it("exposes both views and lets only the host or sender recall", async () => {
    const sender = await player();
    const host = await player();
    const outsider = await player();
    expect((await send(sender, host.id)).json().error).toBe("NOT_ALLIED");
    expect((await send(sender, sender.id)).json().error).toBe("UNKNOWN_BASE");
    expect((await send(sender, randomUUID())).json().error).toBe("UNKNOWN_BASE");
    await ally(host, sender);

    const { id, arrivesAt } = await deploy(sender, host);
    const entry = { id, units: army, status: "travelling", arrivesAt };
    expect(await view(host)).toMatchObject({ garrison: [{ ...entry, baseId: sender.id }] });
    expect(await view(sender)).toMatchObject({
        units: { "unit-a": 7 },
        reinforcing: [{ ...entry, baseId: host.id, returnsAt: null }],
    });
    const duplicate = await send(sender, host.id);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error).toBe("ALREADY_REINFORCING");
    expect((await recall(outsider, id)).statusCode).toBe(404);

    now = new Date(arrivesAt);
    expect((await view(host)).garrison[0].status).toBe("stationed");
    const [recalled] = await behindBaseLock(database.db, sender.id, () => [recall(host, id)]);
    expect(recalled.statusCode).toBe(200);
    expect(recalled.json().garrison).toEqual([]);
    expect((await recall(sender, id)).json().error).toBe("REINFORCEMENT_NOT_RECALLABLE");
    const senderView = await view(sender);
    const [{ returnsAt }] = senderView.reinforcing;
    expect(senderView).toMatchObject({
        units: { "unit-a": 7 },
        reinforcing: [{ id, status: "returning" }],
    });
    now = new Date(returnsAt);
    expect(await view(sender)).toMatchObject({ units: troops, reinforcing: [] });
    expect(await view(sender)).toMatchObject({ units: troops, reinforcing: [] });
    expect((await stored(sender.id)).units).toEqual({ "unit-a": 7 });

    const next = await deploy(sender, host);
    const immediate = await recall(sender, next.id);
    expect(immediate.statusCode).toBe(200);
    expect(immediate.json()).toMatchObject({ units: troops, reinforcing: [] });
    expect((await stored(sender.id)).units).toEqual(troops);
});

it("serializes simultaneous sends from the same base to the same host", async () => {
    const host = await player();
    const sender = await player();
    await ally(host, sender);
    const responses = await behindBaseLock(database.db, host.id, () => [
        send(sender, host.id),
        send(sender, host.id),
    ]);
    expect(
        responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([201, 409]);
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "ALREADY_REINFORCING"
    );
    expect((await view(host)).garrison).toHaveLength(1);
    expect((await stored(sender.id)).units).toEqual({ "unit-a": 7 });
});

it("serializes competing sends for the last garrison capacity", async () => {
    const host = await player();
    const existing = await player();
    const first = await player();
    const second = await player();
    await ally(host, existing, first, second);
    await deploy(existing, host);
    const responses = await behindBaseLock(database.db, host.id, () => [
        send(first, host.id),
        send(second, host.id),
    ]);
    expect(
        responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([201, 409]);
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "GARRISON_FULL"
    );
    expect((await view(host)).garrison).toHaveLength(2);
});

it("allows simultaneous sends in opposite directions without deadlock", async () => {
    const [lower, higher] = [await player(), await player()].toSorted((left, right) =>
        left.id.localeCompare(right.id)
    );
    await ally(lower, higher);
    const responses = await behindBaseLock(
        database.db,
        lower.id,
        () => [send(lower, higher.id), send(higher, lower.id)],
        (bases) => bases.findByIdForUpdate(higher.id)
    );
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect((await view(lower)).garrison).toMatchObject([{ baseId: higher.id }]);
    expect((await view(higher)).garrison).toMatchObject([{ baseId: lower.id }]);
});

it.each(["leave", "kick", "disband"] as const)("recalls both directions on %s", async (change) => {
    const leader = await player();
    const departing = await player();
    const staying = await player();
    await ally(leader, departing, staying);
    const inbound = await deploy(departing, leader);
    const outbound = await deploy(leader, departing);
    const unaffected = await deploy(staying, leader);
    now = change === "leave" ? new Date(now.getTime() + 1_000) : new Date(inbound.arrivesAt);
    const actor = change === "leave" ? departing : leader;
    const response = await app.inject({
        method: "POST",
        url: `${actor.url}/alliance/${change}`,
        headers: actor.headers,
        ...(change === "kick" ? { payload: { baseId: departing.id } } : {}),
    });
    expect(response.statusCode).toBe(200);
    expect(await view(departing)).toMatchObject({
        garrison: [],
        reinforcing: [{ id: inbound.id, status: "returning" }],
    });
    const leaderView = await view(leader);
    expect(leaderView.reinforcing).toMatchObject([{ id: outbound.id, status: "returning" }]);
    if (change === "disband") {
        expect(leaderView.garrison).toEqual([]);
        expect((await view(staying)).reinforcing).toMatchObject([
            { id: unaffected.id, status: "returning" },
        ]);
    } else {
        expect(leaderView.garrison).toMatchObject([{ id: unaffected.id }]);
    }
    now = new Date(leaderView.reinforcing[0].returnsAt);
    expect(await view(leader)).toMatchObject({ units: troops, reinforcing: [] });
    expect(await view(departing)).toMatchObject({ units: troops, reinforcing: [] });
});

it("defends with allies, reports per ally, and walks a wiped-out deployment home", async () => {
    const sender = await player();
    const host = await player();
    const raider = await player();
    await ally(host, sender);
    const deployment = await deploy(sender, host);

    now = new Date(deployment.arrivesAt);
    const sent = await app.inject({
        method: "POST",
        url: `${raider.url}/marches`,
        headers: raider.headers,
        payload: { baseId: host.id, army: { "unit-a": 5 } },
    });
    expect(sent.statusCode).toBe(201);
    const attack = sent
        .json<{ marches: Array<{ id: string; arrivesAt: string }> }>()
        .marches.at(-1)!;

    // The sender reads the fight by replaying the host, which hasn't saved it yet.
    now = new Date(attack.arrivesAt);
    const landedAt = now.getTime();
    const identity = async (owner: Player) => {
        const response = await app.inject({ url: `${owner.url}/profile`, headers: owner.headers });
        const { name, avatar, allianceTag } = response.json();
        return { name, avatar, allianceTag };
    };
    const reports = async (owner: Player) =>
        (
            await app.inject({ method: "GET", url: `${owner.url}/reports`, headers: owner.headers })
        ).json<{ reports: Array<{ type: string; payload: Record<string, unknown> }> }>().reports;
    expect(await reports(sender)).toMatchObject([
        {
            type: "garrison.fought",
            payload: {
                reinforcementId: deployment.id,
                hostBaseId: host.id,
                attackId: attack.id,
                attackerBaseId: raider.id,
                winner: "attacker",
                lost: army,
                profiles: { [host.id]: await identity(host), [raider.id]: await identity(raider) },
            },
        },
    ]);
    expect(await reports(host)).toMatchObject([
        {
            type: "base.attacked",
            payload: {
                allyLosses: { [sender.id]: army },
                profiles: { [sender.id]: await identity(sender) },
            },
        },
    ]);

    const outbound = (await view(sender)).reinforcing;
    expect(outbound).toMatchObject([{ id: deployment.id, status: "returning" }]);
    expect(outbound[0].units).toEqual({});
    expect((await view(host)).garrison).toEqual([]);
    expect((await recall(sender, deployment.id)).statusCode).toBe(409);

    now = new Date(outbound[0].returnsAt);
    expect((await view(sender)).units).toEqual({ "unit-a": 7 });
    expect((await view(sender)).reinforcing).toEqual([]);
    expect(await reports(sender)).toHaveLength(1);
    // A wiped-out deployment no longer blocks a new one to the same host.
    expect((await send(sender, host.id)).statusCode).toBe(201);
    const deployed = await transactions.run(({ reinforcements }) =>
        reinforcements.findById(deployment.id)
    );
    expect(deployed).toMatchObject({
        recall: { at: new Date(landedAt) },
        returned: true,
        defences: [{ attackId: attack.id, at: new Date(landedAt), lost: army }],
    });
});

it("lets a member leave while another alliance's send is blocked", async () => {
    const [leader, member, sender, host] = [
        await player(),
        await player(),
        await player(),
        await player(),
    ];
    await ally(leader, member);
    await ally(sender, host);

    let leaving: ReturnType<typeof leave> | undefined;
    try {
        const [sent] = await behindBaseLock(
            database.db,
            host.id,
            () => [send(sender, host.id)],
            async () => {
                let status: number | undefined;
                leaving = leave(member).then((response) => {
                    status = response.statusCode;
                    return response;
                });
                // Below the 10 seconds after which Postgres ends the idle transaction that holds the lock.
                const limit = { ...WAIT, timeout: 8_000, message: "the leave got no answer" };
                await expect.poll(() => status, limit).toBeDefined();
                expect(status).toBe(200);
            }
        );
        expect(sent.statusCode).toBe(201);
    } finally {
        await leaving;
    }
});

it("recalls a send that commits while its sender is trying to leave", async () => {
    const [sender, host] = [await player(), await player()].toSorted((left, right) =>
        left.id.localeCompare(right.id)
    );
    await ally(host, sender);

    let leaving: ReturnType<typeof leave> | undefined;
    try {
        const [sent] = await behindBaseLock(
            database.db,
            host.id,
            () => [send(sender, host.id)],
            async () => {
                leaving = leave(sender);
                await expectRowLockWaiters(database.db, "bases", 2);
            }
        );
        expect(sent.statusCode).toBe(201);
        expect((await leaving)?.statusCode).toBe(200);
        const { id } = sent.json<{ reinforcing: Array<Deployment> }>().reinforcing[0];
        await transactions.run(async ({ reinforcements }) => {
            expect(await reinforcements.activeInvolving([sender.id, host.id])).toEqual([]);
            expect((await reinforcements.findById(id))?.recall?.at).toEqual(now);
        });
    } finally {
        await leaving;
    }
});
