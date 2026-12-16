import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runMigrations, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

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
async function startApp(databaseUrl: string): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
    });
    onTestFinished(() => app.close());

    return app;
}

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
