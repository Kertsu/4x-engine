import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_FREEZE_DELAY_MS } from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    intakeSourcesOf,
    startTransfer,
    transferArrival,
    type Amounts,
    type ContentPack,
} from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount, homeWorldOf } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { eventFreezer } from "./event-freezer.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pruneMarginMs = 5_000;
let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let app: FastifyInstance;
let pack: ContentPack;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await copyFixturePack();
    try {
        const basePath = join(directory, "base.json");
        const settings = JSON.parse(await readFile(basePath, "utf8"));
        await writeFile(
            basePath,
            JSON.stringify({
                ...settings,
                grants: { ...settings.grants, transferLoad: 800 },
                transferSpeed: 3600,
                transferTaxPercent: 25,
            })
        );
        const rolePath = join(directory, "roles.json");
        const roles = JSON.parse(await readFile(rolePath, "utf8"));
        await writeFile(
            rolePath,
            JSON.stringify([
                ...roles,
                { id: "carrier", grants: { transfers: 1 } },
                { id: "fleet-carrier", grants: { transfers: 20 } },
            ])
        );
        const resourcePath = join(directory, "resources.json");
        const resources = JSON.parse(await readFile(resourcePath, "utf8"));
        await writeFile(
            resourcePath,
            JSON.stringify([...resources, { id: "gems", premium: true, starting: 100 }])
        );
        await writeFile(
            join(directory, "quests.json"),
            JSON.stringify({
                quests: [
                    {
                        id: "shipments",
                        reset: "none",
                        steps: [
                            {
                                count: { on: "resource.transferred", points: 1 },
                                target: 10,
                                reward: { resources: { beta: 1 } },
                            },
                        ],
                    },
                ],
            })
        );
        const eventPath = join(directory, "events.json");
        const events = JSON.parse(await readFile(eventPath, "utf8"));
        await writeFile(
            eventPath,
            JSON.stringify([
                ...events,
                {
                    id: "shipping",
                    durationSeconds: 3600,
                    rules: [{ on: "resource.transferred", points: { per: "amount", points: 1 } }],
                },
            ])
        );
        pack = loadContentPack(directory);
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => now },
            adminToken: "admin",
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
    await postgres?.stop();
});

async function player(role?: string) {
    const { headers } = await createAccount(app);
    const created = await app.inject({ method: "POST", url: "/bases", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    const owner = { id, headers, url: `/bases/${id}` };
    if (role) {
        expect((await post(owner, "/role", { roleId: role })).statusCode).toBe(200);
    }
    return owner;
}

type Player = Awaited<ReturnType<typeof player>>;

const read = (owner: Player, suffix: string) =>
    app.inject({ url: `${owner.url}${suffix}`, headers: owner.headers });
const stored = (id: string) => transactions.run(({ bases }) => bases.findById(id));

const post = (owner: Player, suffix: string, payload?: object) =>
    app.inject({ method: "POST", url: `${owner.url}${suffix}`, headers: owner.headers, payload });

const send = (sender: Player, toBaseId: string, resources: Amounts) =>
    post(sender, "/transfers", { toBaseId, resources });

async function ally(leader: Player, member: Player) {
    const created = await post(leader, "/alliance", { name: `shippers-${leader.id}` });
    expect(created.statusCode).toBe(201);
    const { id: allianceId } = created.json<{ id: string }>();
    await post(member, "/alliance/request", { allianceId });
    expect((await post(leader, "/alliance/approve", { baseId: member.id })).statusCode).toBe(200);
}

async function seedTransfer(sender: Player, receiver: Player) {
    return transactions.runAlone(async ({ arrivals, bases, transfers }) => {
        await bases.lockByIds([sender.id, receiver.id]);
        const sending = (await bases.findByIdForUpdate(sender.id))!;
        const receiving = (await bases.findById(receiver.id))!;
        const { base, transfer } = startTransfer(
            pack,
            sending,
            { id: randomUUID(), receiver: receiving, allied: true, transfers: [] },
            { beta: 20 },
            now
        );
        await transfers.insert(transfer);
        await arrivals.add(transferArrival(transfer));
        await bases.update(base);
        return transfer;
    });
}

it("saves both sides once at arrival, whichever is read first", async () => {
    const sender = await player("carrier");
    const receiver = await player();
    const transfer = await seedTransfer(sender, receiver);
    expect((await read(receiver, "")).json().resources.beta.amount).toBe(200);

    now = transfer.arrivesAt;
    const [inbox, concurrent] = await Promise.all([
        read(sender, "/reports"),
        read(sender, "/reports"),
    ]);
    expect(inbox.json().reports).toEqual([
        {
            id: transfer.id,
            type: "transfer.sent",
            at: now.toISOString(),
            read: false,
            payload: {
                transferId: transfer.id,
                fromBaseId: sender.id,
                toBaseId: receiver.id,
                delivered: { beta: 15 },
            },
        },
    ]);
    expect(concurrent.json()).toEqual(inbox.json());
    expect((await stored(receiver.id))?.resources.beta).toBe(215);
    expect((await read(receiver, "")).json().resources.beta.amount).toBe(215);

    now = addSeconds(now, 1);
    expect((await read(sender, "/quests")).json()).toMatchObject({
        quests: [{ questId: "shipments", steps: [{ points: 1 }] }],
    });
    expect((await read(sender, "/reports")).json()).toEqual(inbox.json());
    expect(await transactions.run(({ transfers }) => transfers.take(transfer.id))).toBeNull();

    now = addMilliseconds(transfer.arrivesAt, pruneMarginMs + 1);
    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.json()).toMatchObject({ settledBases: 0 });
    expect((await stored(receiver.id))?.resources.beta).toBe(215);
    expect((await read(receiver, "/reports")).json().reports).toMatchObject([
        { id: transfer.id, type: "transfer.received", payload: { delivered: { beta: 15 } } },
    ]);
});

it("counts an unsaved sender's transfer when freezing an event's rankings", async () => {
    const sender = await player("carrier");
    const receiver = await player();
    const created = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        payload: { templateId: "shipping", startsAt: now.toISOString() },
    });
    expect(created.statusCode).toBe(201);
    const window = created.json<{ id: string; endsAt: string }>();
    const sent = await seedTransfer(sender, receiver);
    expect(sent.arrivesAt.getTime()).toBeLessThan(Date.parse(window.endsAt));
    now = addMilliseconds(new Date(window.endsAt), DEFAULT_FREEZE_DELAY_MS);

    const frozen = await eventFreezer(pack, { now: () => now }, transactions).freezeDue();
    expect(frozen).toMatchObject({ frozenWindows: 1 });
    const board = await app.inject({
        url: `/events/${window.id}/leaderboard?worldId=${await homeWorldOf(app, sender)}`,
        headers: sender.headers,
    });
    expect(board.json()).toMatchObject({ final: true, entries: [{ id: sender.id, points: 15 }] });
});

it("dispatches taxed cargo, lists it for either side, and lands it after the receiver leaves", async () => {
    const sender = await player("carrier");
    const receiver = await player();
    await ally(sender, receiver);

    const sent = await send(sender, receiver.id, { alpha: 9, beta: 20 });
    expect(sent.statusCode).toBe(201);
    const transfer = sent.json<{ id: string; arrivesAt: string }>();
    expect(transfer).toEqual({
        id: expect.any(String),
        fromBaseId: sender.id,
        toBaseId: receiver.id,
        sent: { alpha: 9, beta: 20 },
        delivered: { alpha: 7, beta: 15 },
        sentAt: now.toISOString(),
        arrivesAt: expect.any(String),
    });
    // This pack limits nobody, but one that does may follow on the same day.
    const counted = await transactions.run(({ bases }) =>
        bases.findReceiver(receiver.id, intakeSourcesOf(pack).parts)
    );
    expect(counted?.intake?.received).toBe(22);
    expect((await read(sender, "")).json().resources.beta.amount).toBe(180);
    expect((await read(receiver, "")).json().resources.beta.amount).toBe(200);
    expect((await post(receiver, "/alliance/leave")).statusCode).toBe(200);

    for (const owner of [sender, receiver]) {
        const page = await read(owner, "/transfers");
        expect(page.statusCode).toBe(200);
        expect(page.json()).toEqual({ transfers: [transfer], next: null, intakeLeft: null });
    }

    now = new Date(transfer.arrivesAt);
    expect((await read(sender, "/transfers")).json()).toEqual({
        transfers: [],
        next: null,
        intakeLeft: null,
    });
    expect((await read(receiver, "/transfers")).json()).toEqual({
        transfers: [],
        next: null,
        intakeLeft: null,
    });
    expect((await read(receiver, "")).json().resources.beta.amount).toBe(215);
});

it("enforces ownership and dispatch rules without debiting rejected requests", async () => {
    const sender = await player("carrier");
    const receiver = await player();
    const stranger = await player();
    await ally(sender, receiver);

    const foreign = { ...sender, headers: stranger.headers };
    expect((await read(foreign, "/transfers")).statusCode).toBe(404);
    const failures = [
        { actor: foreign, to: receiver.id, cargo: { beta: 20 }, status: 404, error: "NOT_FOUND" },
        {
            actor: receiver,
            to: sender.id,
            cargo: { beta: 20 },
            status: 403,
            error: "TRANSFERS_NOT_ALLOWED",
        },
        {
            actor: sender,
            to: sender.id,
            cargo: { beta: 20 },
            status: 400,
            error: "CANNOT_TRANSFER_TO_SELF",
        },
        {
            actor: sender,
            to: stranger.id,
            cargo: { beta: 20 },
            status: 409,
            error: "NOT_SAME_ALLIANCE",
        },
        {
            actor: sender,
            to: randomUUID(),
            cargo: { beta: 20 },
            status: 409,
            error: "NOT_SAME_ALLIANCE",
        },
        {
            actor: sender,
            to: receiver.id,
            cargo: { gems: 1 },
            status: 400,
            error: "RESOURCE_NOT_TRANSFERABLE",
        },
        {
            actor: sender,
            to: receiver.id,
            cargo: {},
            status: 400,
            error: "INVALID_TRANSFER_RESOURCES",
        },
        {
            actor: sender,
            to: receiver.id,
            cargo: { beta: 1.5 },
            status: 400,
            error: "INVALID_TRANSFER_RESOURCES",
        },
        {
            actor: sender,
            to: receiver.id,
            cargo: { beta: 801 },
            status: 400,
            error: "TRANSFER_TOO_LARGE",
        },
        {
            actor: sender,
            to: receiver.id,
            cargo: { beta: 201 },
            status: 409,
            error: "INSUFFICIENT_RESOURCES",
        },
    ] satisfies Array<{ actor: Player; to: string; cargo: Amounts; status: number; error: string }>;
    for (const { actor, to, cargo, status, error } of failures) {
        const denied = await send(actor, to, cargo);
        expect(denied.statusCode, error).toBe(status);
        expect(denied.json().error).toBe(error);
    }
    expect((await read(sender, "/transfers")).json()).toEqual({
        transfers: [],
        next: null,
        intakeLeft: null,
    });
    expect((await read(sender, "")).json().resources.beta.amount).toBe(200);
});

it("only spends one slot and one load for concurrent dispatches and reuses the slot at arrival", async () => {
    const sender = await player("carrier");
    const receiver = await player();
    await ally(sender, receiver);

    const responses = await behindBaseLock(
        database.db,
        receiver.id,
        () => [send(sender, receiver.id, { beta: 20 }), send(sender, receiver.id, { beta: 20 })],
        () => {
            now = addSeconds(now, 1);
        }
    );
    const sent = responses.find(({ statusCode }) => statusCode === 201)!;
    const rejected = responses.find(({ statusCode }) => statusCode === 409)!;
    expect(sent.json().sentAt).toBe(now.toISOString());
    expect(rejected.json().error).toBe("TOO_MANY_TRANSFERS");
    expect((await read(sender, "")).json().resources.beta.amount).toBe(180);
    expect((await read(sender, "/transfers")).json()).toEqual({
        transfers: [sent.json()],
        next: null,
        intakeLeft: null,
    });

    now = new Date(sent.json().arrivesAt);
    const next = await send(sender, receiver.id, { beta: 20 });
    expect(next.statusCode).toBe(201);
    expect((await read(sender, "/transfers")).json()).toEqual({
        transfers: [next.json()],
        next: null,
        intakeLeft: null,
    });
    expect((await read(sender, "/reports")).json().reports).toMatchObject([
        { id: sent.json().id, type: "transfer.sent" },
        { type: "alliance.memberJoined" },
    ]);
});

it("paginates incoming and outgoing transfers without dropping tied dispatches", async () => {
    const sender = await player("fleet-carrier");
    const receiver = await player("carrier");
    await ally(sender, receiver);

    const incoming = await Promise.all(
        Array.from({ length: 20 }, () => send(sender, receiver.id, { beta: 1 }))
    );
    expect(incoming.map(({ statusCode }) => statusCode)).toEqual(Array(20).fill(201));
    const ids = incoming
        .map((response) => response.json<{ id: string }>().id)
        .toSorted((left, right) => right.localeCompare(left));
    now = addMilliseconds(now, 1);
    const outgoing = await send(receiver, sender.id, { beta: 1 });
    expect(outgoing.statusCode).toBe(201);

    const first = await read(receiver, "/transfers");
    expect(first.statusCode).toBe(200);
    const page = first.json<{ transfers: Array<{ id: string }>; next: string }>();
    expect(page.transfers.map(({ id }) => id)).toEqual([outgoing.json().id, ...ids.slice(0, 19)]);
    expect(page.next).toBeTruthy();
    const second = await read(receiver, `/transfers?after=${encodeURIComponent(page.next)}`);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ transfers: [{ id: ids[19] }], next: null });
    expect((await read(receiver, "/transfers?after=invalid")).statusCode).toBe(400);
});
