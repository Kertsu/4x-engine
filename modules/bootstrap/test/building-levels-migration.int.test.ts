import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it, onTestFinished } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
const idOf = (index: number) => `00000000-0000-0000-0000-00000000000${index}`;

it("wraps each stored building level in an array", async () => {
    const postgres = await startPostgres();
    onTestFinished(() => postgres.stop());
    const database = connectForTest(await postgres.createDatabase());

    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_wrap_building_levels.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await database.execute(await readFile(join(migrations, file), "utf8"));
    }

    const stored = [{}, { hall: 0 }, { hall: 12, mill: 0, "lumber-camp": 3 }];
    for (const [index, buildings] of stored.entries()) {
        await database.execute(`
            INSERT INTO accounts (id, name, created_at) VALUES ('${idOf(index)}', 'a', now());
            INSERT INTO bases (id, account_id, name, resources, resources_at, buildings, x, y, version)
                VALUES ('${idOf(index)}', '${idOf(index)}', 'base ${index}', '{"wood": 5}', now(),
                    '${JSON.stringify(buildings)}', ${index}, 0, 4);
        `);
    }
    // Up to the one that gives every base a home world, which wants an empty database.
    const worlds = history.findIndex((name) => name.endsWith("_add_worlds.sql"));
    for (const file of history.slice(migration, worlds)) {
        await database.execute(await readFile(join(migrations, file), "utf8"));
    }

    const { rows: migrated } = await database.execute(
        "select buildings, resources, version from bases order by id"
    );
    expect(migrated.map((base) => base.buildings)).toEqual([
        {},
        { hall: [0] },
        { hall: [12], mill: [0], "lumber-camp": [3] },
    ]);
    expect(migrated).toMatchObject(stored.map(() => ({ resources: { wood: 5 }, version: 4 })));
}, 120_000);
