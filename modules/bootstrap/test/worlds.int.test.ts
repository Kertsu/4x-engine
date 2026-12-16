import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runMigrations, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
const ADMIN = { authorization: "Bearer admin" };

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/** A server on `databaseUrl`, closed when the test ends. */
async function startApp(
    databaseUrl: string,
    packDir = contentPackDir,
    receipts?: FakeReceiptProvider
): Promise<FastifyInstance> {
    const app = await createApp(
        {
            databaseUrl,
            contentPackDir: packDir,
            authSecret: "test",
            adminToken: "admin",
            receiptsFake: receipts !== undefined,
        },
        receipts
    );
    onTestFinished(() => app.close());

    return app;
}

/** A new account's headers. */
async function signUp(app: FastifyInstance) {
    const account = await app.inject({ method: "POST", url: "/accounts", payload: { name: "a" } });
    expect(account.statusCode).toBe(201);

    return { authorization: `Bearer ${account.json().token}` };
}

const openWorld = async (app: FastifyInstance) => {
    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.statusCode).toBe(201);
    return opened.json<{ id: string }>().id;
};

/** Each world, lowest number first. */
async function worldsOf(database: Connection["db"]) {
    const { rows } = await database.execute<{ id: string; number: number; name: string }>(
        "select id, number, name from worlds order by number"
    );

    return rows;
}

/**
 * Holds an open transaction on its own connection that has run `statement`, as a server would
 * that is part-way through its work. `end` commits or rolls it back.
 */
async function holdTransaction(database: Connection["db"], statement: string) {
    const client = await database.$client.connect();
    await client.query(`begin; ${statement}`);

    return {
        async end(outcome: "commit" | "rollback") {
            await client.query(outcome);
            client.release();
        },
    };
}

it("opens World 1 once, after a server that died while opening it, before serving", async () => {
    const databaseUrl = await postgres.createDatabase();
    const database = connectForTest(databaseUrl);
    await runMigrations(database);
    // A server that has written World 1 but not committed it yet, and then dies.
    const dying = await holdTransaction(
        database,
        `insert into worlds (id, number, name, opened_at)
            values ('00000000-0000-0000-0000-000000000001', 1, 'World 1', now())`
    );

    let served = false;
    const starting = Promise.all([startApp(databaseUrl), startApp(databaseUrl)]).then((apps) => {
        served = true;
        return apps;
    });
    // One waits for the dying server's row, the other for its turn.
    await expectSessions(database, "wait_event_type = 'Lock'", 2);
    expect(served).toBe(false);
    await dying.end("rollback");
    const [app] = await starting;

    const worlds = await worldsOf(database);
    expect(worlds).toEqual([{ id: expect.any(String), number: 1, name: "World 1" }]);
    expect(worlds[0].id).not.toBe("00000000-0000-0000-0000-000000000001");
    // A later boot opens nothing.
    await startApp(databaseUrl);
    expect(await worldsOf(database)).toEqual(worlds);

    const opened = await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(opened.json()).toMatchObject({ number: 2, name: "World 2" });
});

it("gives two worlds opened at the same moment numbers of their own", async () => {
    const databaseUrl = await postgres.createDatabase();
    const database = connectForTest(databaseUrl);
    const [first, second] = [await startApp(databaseUrl), await startApp(databaseUrl)];
    // An operator part-way through opening World 2: both requests read World 1 as the newest.
    const opening = await holdTransaction(
        database,
        `insert into worlds (id, number, name, opened_at)
            values (gen_random_uuid(), 2, 'Held', now())`
    );

    const responses = Promise.all(
        [first, second].map((app) =>
            app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN })
        )
    );
    await expectSessions(database, "wait_event_type = 'Lock'", 2);
    await opening.end("commit");

    const numbers = (await responses).map((response) => {
        expect(response.statusCode).toBe(201);
        return response.json().number;
    });
    expect(numbers.toSorted((left, right) => left - right)).toEqual([3, 4]);
    expect((await worldsOf(database)).map(({ number, name }) => [number, name])).toEqual([
        [1, "World 1"],
        [2, "Held"],
        [3, `World 3`],
        [4, `World 4`],
    ]);
});

it("founds each base in the newest world", async () => {
    const databaseUrl = await postgres.createDatabase();
    const database = connectForTest(databaseUrl);
    const app = await startApp(databaseUrl);
    const found = async () => {
        const account = await app.inject({
            method: "POST",
            url: "/accounts",
            payload: { name: "a" },
        });
        const headers = { authorization: `Bearer ${account.json().token}` };
        const base = await app.inject({ method: "POST", url: "/bases", headers });
        expect(base.statusCode).toBe(201);
        const { rows } = await database.execute<{ number: number }>(`
            select number from worlds join bases on bases.home_world_id = worlds.id
            where bases.id = '${base.json().id}'
        `);
        return rows[0].number;
    };

    expect(await found()).toBe(1);
    await app.inject({ method: "POST", url: "/admin/worlds", headers: ADMIN });
    expect(await found()).toBe(2);
});

it("refuses to give a database that has bases worlds, rather than invent their home", async () => {
    const database = connectForTest(await postgres.createDatabase());
    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_add_worlds.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await database.execute(await readFile(join(migrations, file), "utf8"));
    }
    const id = "00000000-0000-0000-0000-000000000001";
    await database.execute(`
        INSERT INTO accounts (id, name, created_at) VALUES ('${id}', 'a', now());
        INSERT INTO bases (id, account_id, name, resources, resources_at, buildings, x, y, version)
            VALUES ('${id}', '${id}', 'a', '{}', now(), '{}', 0, 0, 0);
    `);

    await expect(
        database.execute(await readFile(join(migrations, history[migration]), "utf8"))
    ).rejects.toMatchObject({
        cause: { message: expect.stringContaining("empty the database before this migration") },
    });
});

it("founds one base per account in each world, also when two foundings meet", async () => {
    const databaseUrl = await postgres.createDatabase();
    const database = connectForTest(databaseUrl);
    const app = await startApp(databaseUrl);
    const headers = await signUp(app);
    const found = () => app.inject({ method: "POST", url: "/bases", headers });

    // Both read the newest world, then wait for its row, which a founding locks a key of.
    const held = await holdTransaction(database, "select from worlds for update");
    const meeting = Promise.all([found(), found()]);
    await expectSessions(database, "wait_event_type = 'Lock'", 2);
    await held.end("rollback");
    const answers = await meeting;

    const statuses = answers.map(({ statusCode }) => statusCode);
    expect(statuses.toSorted((left, right) => left - right)).toEqual([201, 409]);
    expect(answers.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "BASE_LIMIT_REACHED"
    );
    expect((await found()).json().error).toBe("BASE_LIMIT_REACHED");
    await openWorld(app);
    expect((await found()).statusCode).toBe(201);
    expect((await found()).json().error).toBe("BASE_LIMIT_REACHED");
    const { rows } = await database.execute("select home_world_id from bases");
    expect(new Set(rows.map((row) => row.home_world_id)).size).toBe(2);
});

it("keeps each of an account's bases apart: purchases, items, VIP, quests and sign-in", async () => {
    const directory = await createPack({
        resources: [
            { id: "food", defaultStorage: 100, starting: 30 },
            { id: "gems", premium: true },
        ],
        buildings: [],
        items: [{ id: "vip-token", effect: { type: "vipPoints", amount: 8 } }],
        vip: {
            levels: [
                { points: 0, dailyReward: { resources: { food: 2 } } },
                { points: 5, dailyReward: { resources: { food: 3 } } },
            ],
        },
        signIn: { days: [{ reward: { resources: { food: 5 } } }] },
        store: [{ id: "token", currency: "food", price: 1, reward: { items: { "vip-token": 1 } } }],
        products: [{ id: "gem-pack", reward: { resources: { gems: 50 } } }],
        quests: {
            quests: [
                {
                    id: "reach-vip",
                    reset: "none",
                    steps: [
                        {
                            count: { on: "vip.levelUp", points: 1 },
                            target: 1,
                            reward: { resources: { food: 1 } },
                        },
                    ],
                },
            ],
        },
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const receipts = new FakeReceiptProvider();
    const app = await startApp(await postgres.createDatabase(), directory, receipts);
    const headers = await signUp(app);
    const found = async () =>
        (await app.inject({ method: "POST", url: "/bases", headers })).json<{ id: string }>().id;
    const first = await found();
    await openWorld(app);
    const second = await found();
    const at = (baseId: string, path: string, method: "GET" | "POST" = "GET", payload?: object) =>
        app.inject({ method, url: `/bases/${baseId}${path}`, headers, payload });

    const bought = await at(second, "/receipts", "POST", {
        provider: "fake",
        receipt: { transactionId: "order-1", productId: "gem-pack" },
    });
    expect(bought.statusCode).toBe(200);
    expect((await at(first, "/store/token/purchase", "POST")).statusCode).toBe(200);
    expect((await at(first, "/items/vip-token/use", "POST")).statusCode).toBe(200);
    for (const baseId of [first, second]) {
        expect((await at(baseId, "/vip/daily", "POST")).statusCode).toBe(200);
        expect((await at(baseId, "/sign-in", "POST")).statusCode).toBe(200);
    }

    expect((await at(first, "")).json()).toMatchObject({
        resources: { food: { amount: 30 - 1 + 3 + 5 }, gems: { amount: 0 } },
    });
    expect((await at(second, "")).json()).toMatchObject({
        resources: { food: { amount: 30 + 2 + 5 }, gems: { amount: 50 } },
        items: {},
    });
    expect((await at(first, "/vip")).json()).toMatchObject({ level: 1 });
    expect((await at(second, "/vip")).json()).toMatchObject({ level: 0 });
    const reached = async (baseId: string) =>
        (await at(baseId, "/quests")).json().quests[0].steps[0].reached;
    expect([await reached(first), await reached(second)]).toEqual([true, false]);
});

it("founds a base in the world the player picks, in two worlds at once, and lists them", async () => {
    const databaseUrl = await postgres.createDatabase();
    const database = connectForTest(databaseUrl);
    const app = await startApp(databaseUrl);
    const [first] = await worldsOf(database);
    const second = await openWorld(app);
    const headers = await signUp(app);
    const found = (payload?: object, key = crypto.randomUUID()) =>
        app.inject({
            method: "POST",
            url: "/bases",
            headers: { ...headers, "idempotency-key": key },
            ...(payload ? { payload } : {}),
        });
    const list = async () =>
        (await app.inject({ url: "/accounts/me/bases", headers })).json().bases;
    expect(await list()).toEqual([]);

    // Each founding waits for the row of its world.
    const held = await holdTransaction(database, "select from worlds for update");
    const key = crypto.randomUUID();
    const meeting = Promise.all([found({ worldId: second }, key), found({ worldId: first.id })]);
    await expectSessions(database, "wait_event_type = 'Lock'", 2);
    await held.end("rollback");
    const [inSecond, inFirst] = (await meeting).map((answer) => {
        expect(answer.statusCode).toBe(201);
        return answer.json<{ id: string }>().id;
    });

    expect(await list()).toEqual([
        {
            baseId: inFirst,
            world: { id: first.id, number: 1, name: "World 1" },
            profile: expect.objectContaining({ baseId: inFirst, allianceTag: null }),
        },
        {
            baseId: inSecond,
            world: { id: second, number: 2, name: "World 2" },
            profile: expect.objectContaining({ baseId: inSecond }),
        },
    ]);
    // The same key: the same founding again, but never one in another world.
    const repeat = await found({ worldId: second }, key);
    expect(repeat.statusCode).toBe(201);
    expect(repeat.headers["idempotent-replayed"]).toBe("true");
    expect(repeat.json().id).toBe(inSecond);
    const elsewhere = await found({ worldId: first.id }, key);
    expect(elsewhere.statusCode).toBe(409);
    expect(elsewhere.json().error).toBe("IDEMPOTENCY_KEY_REUSED");

    const unknown = await found({ worldId: crypto.randomUUID() });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe("UNKNOWN_WORLD");
    expect((await found({ worldId: "World 1" })).statusCode).toBe(400);
    expect(await list()).toHaveLength(2);
    const other = await signUp(app);
    expect((await app.inject({ url: "/accounts/me/bases", headers: other })).json()).toEqual({
        bases: [],
    });
});
