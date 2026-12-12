import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { addMilliseconds, addSeconds, startTransfer, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createApp, loadContentPack } from "../src/app.js";

const fixture = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const pruneMarginMs = 5_000;
let now = new Date("2026-01-01T00:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance;
let pack: ContentPack;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    const directory = await mkdtemp(join(tmpdir(), "4x-transfers-"));
    try {
        await cp(fixture, directory, { recursive: true });
        const colonyPath = join(directory, "colony.json");
        const settings = JSON.parse(await readFile(colonyPath, "utf8"));
        await writeFile(
            colonyPath,
            JSON.stringify({
                ...settings,
                grants: { ...settings.grants, transfers: 1, transferLoad: 800 },
                transferSpeed: 3600,
                transferTaxPercent: 25,
            })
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
    await container?.stop();
});

async function player() {
    const account = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    const headers = { authorization: `Bearer ${account.json().token}` };
    const created = await app.inject({ method: "POST", url: "/colonies", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    return { id, headers, url: `/colonies/${id}` };
}

type Player = Awaited<ReturnType<typeof player>>;

const read = (owner: Player, suffix: string) =>
    app.inject({ url: `${owner.url}${suffix}`, headers: owner.headers });
const stored = (id: string) => transactions.run(({ colonies }) => colonies.findById(id));

async function seedTransfer(sender: Player, receiver: Player) {
    return transactions.runAlone(async ({ colonies, transfers }) => {
        const sending = (await colonies.findByIdForUpdate(sender.id))!;
        const receiving = (await colonies.findById(receiver.id))!;
        const { colony, transfer } = startTransfer(
            pack,
            sending,
            { id: randomUUID(), receiver: receiving, allied: true, transfers: [] },
            { beta: 20 },
            now
        );
        await transfers.insert(transfer);
        await colonies.update(colony);
        return transfer;
    });
}

it("saves each side once at arrival and retains unsaved landings for replay", async () => {
    const sender = await player();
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
                fromColonyId: sender.id,
                toColonyId: receiver.id,
                delivered: { beta: 15 },
            },
        },
    ]);
    expect(concurrent.json()).toEqual(inbox.json());
    expect((await stored(receiver.id))?.resources.beta).toBe(200);
    expect((await read(receiver, "")).json().resources.beta.amount).toBe(215);

    now = addSeconds(now, 1);
    expect((await read(sender, "/quests")).json()).toMatchObject({
        quests: [{ questId: "shipments", steps: [{ points: 1 }] }],
    });
    expect((await read(sender, "/reports")).json()).toEqual(inbox.json());
    expect(await transactions.runAlone(({ transfers }) => transfers.prune(now))).toBe(0);

    now = addMilliseconds(transfer.arrivesAt, pruneMarginMs + 1);
    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.json()).toMatchObject({ settledColonies: 1, transfers: 1 });
    expect((await stored(receiver.id))?.resources.beta).toBe(215);
    expect((await read(receiver, "/reports")).json().reports).toMatchObject([
        { id: transfer.id, type: "transfer.received", payload: { delivered: { beta: 15 } } },
    ]);
});

it("counts an unsaved sender's transfer when finalizing a ranked event", async () => {
    const sender = await player();
    const receiver = await player();
    const created = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin" },
        payload: { templateId: "shipping", startsAt: now.toISOString() },
    });
    expect(created.statusCode).toBe(201);
    const window = created.json<{ id: string; endsAt: string }>();
    const sent = await seedTransfer(sender, receiver);
    expect(sent.arrivesAt.getTime()).toBeLessThan(Date.parse(window.endsAt));
    now = addSeconds(new Date(window.endsAt), 60);

    const board = await app.inject({
        url: `/events/${window.id}/leaderboard`,
        headers: sender.headers,
    });
    expect(board.json()).toMatchObject({ final: true, entries: [{ id: sender.id, points: 15 }] });
});
