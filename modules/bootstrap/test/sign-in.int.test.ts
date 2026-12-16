import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { behindColonyLock } from "./postgres-locks.js";

const files = {
    resources: [{ id: "food", defaultStorage: 100, starting: 30 }],
    buildings: [],
    items: [{ id: "food-crate", effect: { type: "resources", amounts: { food: 10 } } }],
    vip: { dayResetHourUtc: 4, levels: [{ points: 0 }, { points: 5 }] },
    signIn: {
        days: [
            { reward: { resources: { food: 5 }, items: { "food-crate": 1 } }, vipPoints: 5 },
            { reward: { resources: { food: 10 } } },
        ],
    },
    quests: {
        quests: [
            {
                id: "streak",
                reset: "none",
                steps: [
                    {
                        count: { on: "signIn.claimed", where: { streak: { min: 2 } }, points: 1 },
                        target: 1,
                        reward: { resources: { food: 1 } },
                    },
                ],
            },
        ],
    },
};

const start = new Date("2026-01-01T03:59:59.999Z");
let now = start;
let container: StartedPostgreSqlContainer;
let connection: ReturnType<typeof connect>;
let api: FastifyInstance;
let withoutSignIn: FastifyInstance;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const databaseUrl = container.getConnectionUri();
    connection = connect(databaseUrl);
    const directory = await mkdtemp(join(tmpdir(), "4x-sign-in-"));
    try {
        const { signIn, ...filesWithoutSignIn } = files;
        await Promise.all(
            Object.entries(filesWithoutSignIn).map(([name, value]) =>
                writeFile(join(directory, `${name}.json`), JSON.stringify(value))
            )
        );
        const config = {
            databaseUrl,
            authSecret: "test",
            clock: { now: () => now },
            contentPackDir: directory,
        };
        withoutSignIn = await createApp(config);
        await writeFile(join(directory, "signIn.json"), JSON.stringify(signIn));
        api = await createApp(config);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

beforeEach(() => {
    now = start;
});

afterAll(async () => {
    await api?.close();
    await withoutSignIn?.close();
    await connection?.close();
    await container?.stop();
});

async function signUp(app = api) {
    const response = await app.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: "tester" },
    });
    expect(response.statusCode).toBe(201);
    return { authorization: `Bearer ${response.json().token}` };
}

async function found(app = api) {
    const headers = await signUp(app);
    const response = await app.inject({ method: "POST", url: "/colonies", headers });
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

it("awards once when two sign-ins wait across the reset hour", async () => {
    const { id, root, headers } = await found();
    const url = `${root}/sign-in`;
    const getStatus = () => api.inject({ url, headers });
    const claim = () => api.inject({ method: "POST", url, headers });

    const initial = await getStatus();
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
        streak: 0,
        claimedToday: false,
        nextReward: files.signIn.days[0],
    });
    const first = await claim();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
        streak: 1,
        resources: { food: 5 },
        debtPaid: {},
        items: { "food-crate": 1 },
        vipPoints: 5,
    });
    expect((await getStatus()).json()).toEqual({
        streak: 1,
        claimedToday: true,
        nextReward: { reward: { resources: { food: 10 }, items: {} } },
    });

    const reset = new Date("2026-01-01T04:00:00.000Z");
    const responses = await behindColonyLock(
        connection.db,
        id,
        () => [claim(), claim()],
        () => {
            now = reset;
        }
    );
    const [accepted, rejected] = responses.toSorted(
        (left, right) => left.statusCode - right.statusCode
    );
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({
        streak: 2,
        resources: { food: 10 },
        debtPaid: {},
        items: {},
        vipPoints: 0,
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ error: "ALREADY_SIGNED_IN" });
    expect((await getStatus()).json()).toMatchObject({ streak: 2, claimedToday: true });

    const colony = await api.inject({ url: root, headers });
    expect(colony.json()).toMatchObject({
        resources: { food: { amount: 45 } },
        items: { "food-crate": 1 },
    });
    const vip = await api.inject({ url: `${root}/vip`, headers });
    expect(vip.json()).toMatchObject({ level: 1, points: 5 });
    const inbox = await api.inject({ url: `${root}/reports`, headers });
    const signInReports = inbox
        .json<{ reports: Array<{ type: string }> }>()
        .reports.filter(({ type }) => type === "signIn.claimed");
    expect(signInReports).toHaveLength(2);
    expect(signInReports).toContainEqual(
        expect.objectContaining({ at: reset.toISOString(), payload: { streak: 2 } })
    );
    const quests = await api.inject({ url: `${root}/quests`, headers });
    expect(quests.json().quests).toMatchObject([
        { questId: "streak", steps: [{ points: 1, reached: true }] },
    ]);
});

it.each(["GET", "POST"] as const)("requires colony ownership for %s", async (method) => {
    const { root, headers } = await found();
    const url = `${root}/sign-in`;
    expect((await api.inject({ method, url })).statusCode).toBe(401);
    expect((await api.inject({ method, url, headers: await signUp() })).statusCode).toBe(404);
    expect(
        (await api.inject({ method, url: `/colonies/${randomUUID()}/sign-in`, headers })).statusCode
    ).toBe(404);
});

it("returns neutral status and rejects claims without signIn.json", async () => {
    const { root, headers } = await found(withoutSignIn);
    const url = `${root}/sign-in`;
    const status = await withoutSignIn.inject({ url, headers });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ streak: 0, claimedToday: false, nextReward: null });

    const claim = await withoutSignIn.inject({ method: "POST", url, headers });
    expect(claim.statusCode).toBe(404);
    expect(claim.json()).toMatchObject({ error: "SIGN_IN_DISABLED" });
});
