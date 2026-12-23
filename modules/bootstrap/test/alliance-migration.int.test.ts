import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect } from "@4x-engine/persistence";
import { expect, it, onTestFinished } from "vitest";

import { startPostgres } from "./test-database.js";

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

it("puts each existing alliance in its leader's current world", async () => {
    const postgres = await startPostgres();
    const { db, close } = connect(await postgres.createDatabase());
    onTestFinished(async () => {
        await close();
        await postgres.stop();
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
        INSERT INTO bases (id, account_id, name, profile_group_id, resources, resources_at, buildings, x, y, version)
            VALUES
            ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'grouped', 'red', '{}', now(), '{}', 1, 0, 0),
            ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000002', 'ungrouped', null, '{}', now(), '{}', 2, 0, 0);
        INSERT INTO alliances (id, name, leader_base_id, created_at) VALUES
            ('00000000-0000-0000-0000-00000000000a', 'Red', '00000000-0000-0000-0000-000000000001', now()),
            ('00000000-0000-0000-0000-00000000000b', 'Loose', '00000000-0000-0000-0000-000000000002', now());
    `);
    // Up to the one that gives every base a home world, which wants an empty database.
    const worlds = history.findIndex((name) => name.endsWith("_add_worlds.sql"));
    for (const file of history.slice(migration, worlds)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    const { rows } = await db.execute("select world_id from alliances order by id");
    expect(rows.map((alliance) => alliance.world_id)).toEqual(["red", null]);
}, 120_000);

it("leaves the alliances there are joining by request", async () => {
    const postgres = await startPostgres();
    const { db, close } = connect(await postgres.createDatabase());
    onTestFinished(async () => {
        await close();
        await postgres.stop();
    });

    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_add_alliance_invites.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    await db.execute(`
        INSERT INTO worlds (id, number, name, opened_at) VALUES
            ('00000000-0000-0000-0000-000000000001', 1, 'First', now());
        INSERT INTO alliances (id, world_id, name, description, leader_base_id, created_at) VALUES
            ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'Red', 'old',
                '00000000-0000-0000-0000-000000000001', now());
    `);
    await db.execute(await readFile(join(migrations, history[migration]), "utf8"));

    const { rows } = await db.execute("select name, description, join_policy from alliances");
    expect(rows).toEqual([{ name: "Red", description: "old", join_policy: "request" }]);
}, 120_000);
