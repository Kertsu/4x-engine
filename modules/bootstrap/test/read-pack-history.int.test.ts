import { readPackHistory, schema, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { fixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** PACK_LOCK, which the engine keeps to itself. */
const PACK_LOCK = 4_000_000_003;

const LIMITS = {
    connectionMs: 20_000,
    queryMs: 20_000,
    lockMs: 20_000,
    transactionMs: 20_000,
    longTransactionMs: 20_000,
    idleTransactionMs: 20_000,
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** Boots a server on the fixture pack and stops it again. */
async function bootOnce() {
    const app = await createApp({ databaseUrl, contentPackDir: fixturePack, authSecret: "test" });
    await app.close();
}

/** The URL of a new user who may open one connection and do only what `grants` say. */
async function userWith(...grants: Array<string>): Promise<string> {
    const name = `reader_${crypto.randomUUID().replaceAll("-", "")}`;
    await database.execute(`create role ${name} login password 'reader' connection limit 1`);
    for (const grant of grants) {
        await database.execute(`${grant} to ${name}`);
    }

    const url = new URL(databaseUrl);
    url.username = name;
    url.password = "reader";
    return url.href;
}

it("reads what the server stored, as a user who may only select from the one table", async () => {
    await bootOnce();
    const reader = await userWith("grant select on pack_versions");

    const history = await readPackHistory(reader, LIMITS);

    expect(history).toEqual(await database.select().from(schema.packVersions));
    expect(history).toHaveLength(1);
    // It left no connection behind: this user may have only one.
    expect(await readPackHistory(reader, LIMITS)).toEqual(history);
});

it("finds no pack in a database no server has booted on", async () => {
    expect(await readPackHistory(databaseUrl, LIMITS)).toEqual([]);
});

it("reads a database from before the later columns", async () => {
    await bootOnce();
    const [stored] = await readPackHistory(databaseUrl, LIMITS);
    await database.execute("alter table pack_versions drop column shape, drop column retired_at");

    expect(await readPackHistory(databaseUrl, LIMITS)).toEqual([
        { ...stored, shape: null, retiredAt: null },
    ]);
});

it("fails for a user who can't read the table, rather than finding no packs", async () => {
    await bootOnce();
    await expect(readPackHistory(await userWith(), LIMITS)).rejects.toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ code: "42501" }) })
    );

    await database.execute("revoke usage on schema public from public");
    const blind = await userWith("grant select on pack_versions");
    await expect(readPackHistory(blind, LIMITS)).rejects.toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ code: "42P01" }) })
    );
});

it("doesn't wait for a server that has its turn to boot and is making a pack active", async () => {
    await bootOnce();
    const server = await database.$client.connect();
    onTestFinished(() => server.release(true));
    await server.query(`select pg_advisory_lock(${PACK_LOCK})`);
    await server.query("begin");
    await server.query("update pack_versions set active = false");

    // Short limits: waiting for either lock would fail.
    const history = await readPackHistory(databaseUrl, { ...LIMITS, lockMs: 500, queryMs: 2000 });

    expect(history.map(({ active }) => active)).toEqual([true]);
});

it("takes no lock but a select's, and gives up on a migration of the table", async () => {
    await bootOnce();
    const migration = await database.$client.connect();
    onTestFinished(() => migration.release(true));
    await migration.query("begin");
    await migration.query("lock table pack_versions in access exclusive mode");

    // While it waits for the table, every lock it has or wants shows.
    const reading = readPackHistory(databaseUrl, { ...LIMITS, lockMs: 3000 });
    const outcome = expect(reading).rejects.toThrow(
        expect.objectContaining({ code: "SERVER_BUSY", reason: "lock_limit" })
    );
    const isReader = "query like '%to_jsonb(pack_versions)%' and wait_event_type = 'Lock'";
    await expectSessions(database, isReader, 1);
    const { rows } = await database.execute<{ mode: string; locktype: string }>(`
        select distinct mode, locktype from pg_locks where locktype <> 'virtualxid' and pid in (
            select pid from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid() and ${isReader}
        )
    `);

    expect(rows).toEqual([{ mode: "AccessShareLock", locktype: "relation" }]);
    await outcome;
});
