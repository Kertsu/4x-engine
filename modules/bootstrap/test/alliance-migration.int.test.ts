import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { expect, it, onTestFinished } from "vitest";

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

it("puts each existing alliance in its leader's current group", async () => {
    const container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const { db, close } = connect(container.getConnectionUri());
    onTestFinished(async () => {
        await close();
        await container.stop();
    });

    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_add_alliance_groups.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    await db.execute(`
        INSERT INTO accounts (id, name, created_at) VALUES
            ('00000000-0000-0000-0000-000000000001', 'grouped', now()),
            ('00000000-0000-0000-0000-000000000002', 'ungrouped', now());
        INSERT INTO colonies (id, account_id, name, profile_group_id, resources, resources_at, buildings, x, y, version)
            VALUES
            ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'grouped', 'red', '{}', now(), '{}', 1, 0, 0),
            ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000002', 'ungrouped', null, '{}', now(), '{}', 2, 0, 0);
        INSERT INTO alliances (id, name, leader_colony_id, created_at) VALUES
            ('00000000-0000-0000-0000-00000000000a', 'Red', '00000000-0000-0000-0000-000000000001', now()),
            ('00000000-0000-0000-0000-00000000000b', 'Loose', '00000000-0000-0000-0000-000000000002', now());
    `);
    for (const file of history.slice(migration)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    const migrated = await new PgUnitOfWork(db).run(({ alliances }) =>
        Promise.all(
            ["a", "b"].map((suffix) =>
                alliances.findById(`00000000-0000-0000-0000-00000000000${suffix}`)
            )
        )
    );
    expect(migrated.map((alliance) => alliance?.groupId)).toEqual(["red", null]);
}, 120_000);
