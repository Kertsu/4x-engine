import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { connect } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createApp } from "./test-app.js";
import { WAIT } from "./test-database.js";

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

let container: StartedPostgreSqlContainer;
let databaseUrl: string;
let database: ReturnType<typeof connect>;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
}, 120_000);

afterAll(() => container?.stop());

/** An empty database for each test. */
beforeEach(async () => {
    const name = `boot_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = connect(container.getConnectionUri());
    await admin.db.execute(`create database ${name}`);
    await admin.close();

    const url = new URL(container.getConnectionUri());
    url.pathname = name;
    databaseUrl = url.href;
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
