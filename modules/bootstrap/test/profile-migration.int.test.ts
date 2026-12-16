import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect } from "@4x-engine/persistence";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { expect, it, onTestFinished } from "vitest";

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

it("backfills world-scoped names without taking existing suffixes, then enforces uniqueness", async () => {
    const container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const { db, close } = connect(container.getConnectionUri());
    onTestFinished(async () => {
        await close();
        await container.stop();
    });

    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_add_base_profiles.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    await db.execute(`
        INSERT INTO accounts (id, name, created_at) VALUES
            ('00000000-0000-0000-0000-000000000001', ' Élan ', now()),
            ('00000000-0000-0000-0000-000000000002', 'élan', now()),
            ('00000000-0000-0000-0000-000000000003', 'Élan#2', now()),
            ('00000000-0000-0000-0000-000000000004', 'Élan', now());
        INSERT INTO bases (id, account_id, resources, resources_at, buildings, x, y, version)
            SELECT id, id, '{}', now(), '{}', row_number() OVER (ORDER BY id), 0, 0 FROM accounts;
        INSERT INTO base_groups (base_id, group_id, joined_at, left_at) VALUES
            ('00000000-0000-0000-0000-000000000001', 'old', now() - interval '1 day', now()),
            ('00000000-0000-0000-0000-000000000004', 'other', date_trunc('milliseconds', now()), null);
    `);
    // Up to the one that gives every base a home world, which wants an empty database.
    const worlds = history.findIndex((name) => name.endsWith("_add_worlds.sql"));
    for (const file of history.slice(migration, worlds)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    const { rows } = await db.execute("select name from bases order by id");
    expect(rows.map((base) => base.name)).toEqual(["Élan", "élan#3", "Élan#2", "Élan"]);
    await expect(
        db.execute(
            "update bases set name = ' éLAN ' where id = '00000000-0000-0000-0000-000000000002'"
        )
    ).rejects.toMatchObject({ cause: { constraint: "bases_profile_name_key" } });
}, 120_000);
