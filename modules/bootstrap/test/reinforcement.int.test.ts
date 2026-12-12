import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { recallReinforcement, settle, startReinforcement, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createApp, loadContentPack } from "../src/app.js";

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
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
    pack = loadContentPack(contentPackDir);
    app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock,
        maintenanceToken: "maintenance",
        pruneMarginMs,
    });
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
    await transactions.run(async ({ colonies }) => {
        const colony = (await colonies.findByIdForUpdate(id))!;
        await colonies.update({ ...colony, units: troops });
    });
    return { id, headers, url: `/colonies/${id}` };
}

const stored = (id: string) =>
    transactions.run(async ({ colonies }) => (await colonies.findById(id))!);
const prune = () =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

it("keeps a recalled row until the sender has saved its return and the margin has passed", async () => {
    const sender = await player();
    const host = await player();
    const id = randomUUID();
    await transactions.runAlone(async (repositories) => {
        const sending = (await repositories.colonies.findByIdForUpdate(sender.id))!;
        const hosting = (await repositories.colonies.findById(host.id))!;
        const sent = startReinforcement(
            pack,
            sending,
            { id, host: hosting, allied: true },
            army,
            now
        );
        await repositories.reinforcements.insert(sent.reinforcement);
        await repositories.colonies.update(sent.colony);
    });

    const [row] = (await stored(host.id)).reinforcements;
    const recalled = recallReinforcement(row, row.arrivesAt);
    await transactions.runAlone(({ reinforcements }) => reinforcements.recall(recalled));
    expect((await stored(host.id)).reinforcements).toEqual([]);
    expect((await stored(sender.id)).reinforcements).toEqual([recalled]);

    now = recalled.recall.returnsAt;
    const loaded = await stored(sender.id);
    expect(loaded.units).toEqual({ "unit-a": 7 });
    expect(settle(pack, loaded, now).units).toEqual(troops);
    expect((await prune()).json().reinforcements).toBe(0);

    now = new Date(now.getTime() + pruneMarginMs + 1);
    expect(await transactions.runAlone(({ reinforcements }) => reinforcements.prune(now))).toBe(0);
    expect((await prune()).json()).toMatchObject({ settledColonies: 1, reinforcements: 1 });
    expect((await stored(sender.id)).units).toEqual(troops);
    expect(await transactions.run(({ reinforcements }) => reinforcements.findById(id))).toBeNull();
});
