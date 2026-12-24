import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { connect } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createApp } from "./test-app.js";
import { expectSessions, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

/** How often an app closed its pool. `connect` itself stays real. */
let poolsClosed = 0;
vi.mock(import("@4x-engine/persistence"), async (importOriginal) => {
    const persistence = await importOriginal();
    return {
        ...persistence,
        connect: (url) => {
            const { db, close } = persistence.connect(url);
            return {
                db,
                close: () => {
                    poolsClosed += 1;
                    return close();
                },
            };
        },
    };
});

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: ReturnType<typeof connect>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/** An empty database for each test. */
beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connect(databaseUrl);
    onTestFinished(() => database.close());
    poolsClosed = 0;
});

function startApp(): Promise<FastifyInstance> {
    return createApp({ databaseUrl, contentPackDir, authSecret: "test" });
}

async function recordedTimes(): Promise<Array<number>> {
    const { rows } = await database.db.execute<{ created_at: string }>(
        "select created_at from drizzle.__drizzle_migrations order by id"
    );
    return rows.map((row) => Number(row.created_at));
}

async function readJournal(): Promise<Array<{ tag: string; when: number }>> {
    return JSON.parse(await readFile(`${migrations}/meta/_journal.json`, "utf8")).entries;
}

it("brings up two apps that start at once on an empty database", async () => {
    // Both apps must create this schema. Holding its name stops them before either has migrated.
    const blocker = await database.db.$client.connect();
    await blocker.query("begin; create schema drizzle");
    const starting = Promise.allSettled([startApp(), startApp()]);
    try {
        await expect
            .poll(async () => {
                const { rows } = await database.db.execute<{ count: number }>(`
                    select count(*)::int as count from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'
                `);
                return rows[0].count;
            }, WAIT)
            .toBe(2);
    } finally {
        await blocker.query("rollback");
        blocker.release();
    }

    const results = await starting;
    for (const result of results) {
        if (result.status === "fulfilled") {
            await result.value.close();
        }
    }

    expect(results).toEqual([
        { status: "fulfilled", value: expect.anything() },
        { status: "fulfilled", value: expect.anything() },
    ]);
    expect(await recordedTimes()).toEqual((await readJournal()).map(({ when }) => when));
});

/** Work that a server of the version before has in progress, until `end` is called. */
async function workInProgress() {
    const working = await database.db.$client.connect();
    await working.query("begin; select pg_advisory_xact_lock_shared(4000000001)");
    return async () => {
        await working.query("rollback");
        working.release();
    };
}

it("runs new migrations only once the work in progress has ended", async () => {
    const end = await workInProgress();
    const starting = startApp();
    try {
        await expectSessions(database.db, "wait_event = 'advisory'", 1);
        // It holds no table meanwhile, which that work could still need.
        const { rows } = await database.db.execute(`
            select from pg_locks join pg_stat_activity using (pid)
            where wait_event = 'advisory' and relation is not null
        `);
        expect(rows).toEqual([]);
    } finally {
        await end();
    }

    await (await starting).close();
});

it("holds other work up only briefly while the work in progress takes long", async () => {
    const end = await workInProgress();
    const starting = startApp();
    const request = await database.db.$client.connect();
    try {
        await expectSessions(database.db, "wait_event = 'advisory'", 1);

        // As every unit of work begins. It gives up after 5 seconds.
        await request.query("begin; set local lock_timeout = '5s'");
        await request.query("select pg_advisory_xact_lock_shared(4000000001)");
    } finally {
        await request.query("rollback");
        request.release();
        await end();
    }

    await (await starting).close();
});

it("waits for nobody without a new migration", async () => {
    await (await startApp()).close();

    const end = await workInProgress();

    await (await startApp()).close();
    await end();
});

it("refuses a database that skipped a migration until it is applied by hand", async () => {
    await (await startApp()).close();
    // A migration whose statement still fits the schema: later ones renamed the columns of some.
    const skipped = (await readJournal()).find(({ tag }) =>
        tag.endsWith("_add_membership_base_index")
    )!;
    await database.db.execute("drop index alliance_memberships_base_id_joined_at_idx");
    await database.db.execute(
        `delete from drizzle.__drizzle_migrations where created_at = ${skipped.when}`
    );
    poolsClosed = 0;

    await expect(startApp()).rejects.toThrow(`MIGRATION_SKIPPED: ${skipped.tag}`);
    expect(poolsClosed).toBe(1);

    // The way out that docs/getting-started.md gives. Coming up also proves the lock was released.
    const migration = await readFile(`${migrations}/${skipped.tag}.sql`, "utf8");
    const hash = createHash("sha256").update(migration).digest("hex");
    await database.db.execute(`
        begin;
        ${migration};
        insert into drizzle.__drizzle_migrations (hash, created_at) values ('${hash}', ${skipped.when});
        commit;
    `);
    await (await startApp()).close();
});

it("accepts a database that a newer server has already migrated", async () => {
    await (await startApp()).close();
    await database.db.execute(`
        insert into drizzle.__drizzle_migrations (hash, created_at)
        values ('newer', ${Date.UTC(2099, 0, 1)})
    `);

    await (await startApp()).close();
});
