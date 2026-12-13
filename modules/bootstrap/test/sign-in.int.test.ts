import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createApp } from "../src/app.js";

const files = {
    resources: [{ id: "food", baseStorage: 100, starting: 30 }],
    buildings: [],
    items: [{ id: "food-crate", effect: { type: "resources", amounts: { food: 10 } } }],
    vip: { dayResetHourUtc: 4, levels: [{ points: 0 }, { points: 5 }] },
    signIn: {
        days: [
            { reward: { resources: { food: 5 }, items: { "food-crate": 1 } }, vipPoints: 5 },
            { reward: { resources: { food: 10 } } },
        ],
    },
};

const start = new Date("2026-01-01T03:59:59.999Z");
let now = start;
let container: StartedPostgreSqlContainer;
let connection: ReturnType<typeof connect>;
let api: FastifyInstance;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    connection = connect(databaseUrl);
    const directory = await mkdtemp(join(tmpdir(), "4x-sign-in-"));
    try {
        await Promise.all(
            Object.entries(files).map(([name, value]) =>
                writeFile(join(directory, `${name}.json`), JSON.stringify(value))
            )
        );
        api = await createApp({
            databaseUrl,
            authSecret: "test",
            clock: { now: () => now },
            contentPackDir: directory,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

beforeEach(() => {
    now = start;
});

afterAll(async () => {
    await api?.close();
    await connection?.close();
    await container?.stop();
});

async function signUp() {
    const response = await api.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    expect(response.statusCode).toBe(201);
    return { authorization: `Bearer ${response.json().token}` };
}

async function found() {
    const headers = await signUp();
    const response = await api.inject({ method: "POST", url: "/colonies", headers });
    expect(response.statusCode).toBe(201);
    const { id } = response.json<{ id: string }>();
    return { id, headers, root: `/colonies/${id}` };
}

it("round-trips a colony's sign-in streak and exact claim time", async () => {
    const { id } = await found();
    const transactions = new PgUnitOfWork(connection.db);
    const progress = { streak: 2, lastClaimedAt: start };

    await transactions.run(async ({ colonies }) => {
        const colony = (await colonies.findByIdForUpdate(id))!;
        expect(colony.signIn).toBeNull();
        await colonies.update({ ...colony, signIn: progress });
    });

    const colony = await transactions.run(({ colonies }) => colonies.findById(id));
    expect(colony?.signIn).toEqual(progress);
});
