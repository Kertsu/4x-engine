import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it, onTestFinished } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));
const BASE = "00000000-0000-0000-0000-000000000001";

it("renames the group scope to world in frozen rankings and receipts", async () => {
    const postgres = await startPostgres();
    onTestFinished(() => postgres.stop());
    const database = connectForTest(await postgres.createDatabase());

    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_rename_groups_to_worlds.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await database.execute(await readFile(join(migrations, file), "utf8"));
    }

    const points = [
        { windowId: "a", personalPoints: 2, group: { id: "red", points: 1 } },
        { windowId: "b", personalPoints: 3, alliance: { id: "x", points: 4 } },
    ];
    await database.execute(`
        INSERT INTO accounts (id, name, created_at) VALUES ('${BASE}', 'a', now());
        INSERT INTO bases (id, account_id, name, profile_group_id, resources, resources_at, buildings, x, y, version)
            VALUES ('${BASE}', '${BASE}', 'a', 'red', '{}', now(), '{}', 0, 0, 0);
        INSERT INTO receipts (provider, transaction_id, status, product_id, account_id, base_id,
                granted_at, amounts, items, event_points, quest_progress)
            VALUES ('fake', 'grouped', 'granted', 'gems', '${BASE}', '${BASE}', now(), '{}', '{}',
                '${JSON.stringify(points)}', '[]'),
                ('fake', 'plain', 'granted', 'gems', '${BASE}', '${BASE}', now(), '{}', '{}',
                '[]', '[]');
        INSERT INTO event_rankings (window_id, scope, rank, id, points, claim_ends_at) VALUES
            ('a', 'group', 1, 'red', 1, now()),
            ('a', 'alliance', 1, 'x', 4, now());
        INSERT INTO base_groups (base_id, group_id, joined_at) VALUES ('${BASE}', 'red', now());
        INSERT INTO event_group_points (base_id, window_id, group_id, points)
            VALUES ('${BASE}', 'a', 'red', 1);
    `);
    await database.execute(await readFile(join(migrations, history[migration]), "utf8"));

    const { rows: receipts } = await database.execute(
        "select transaction_id, event_points from receipts order by transaction_id"
    );
    expect(receipts).toEqual([
        {
            transaction_id: "grouped",
            event_points: [
                { windowId: "a", personalPoints: 2, world: { id: "red", points: 1 } },
                points[1],
            ],
        },
        { transaction_id: "plain", event_points: [] },
    ]);
    const { rows: rankings } = await database.execute(
        "select scope, id from event_rankings order by scope"
    );
    expect(rankings).toEqual([
        { scope: "alliance", id: "x" },
        { scope: "world", id: "red" },
    ]);
    const { rows: kept } = await database.execute(`
        select (select world_id from base_worlds) as stint,
            (select world_id from event_world_points) as given,
            (select profile_world_id from bases) as profile
    `);
    expect(kept).toEqual([{ stint: "red", given: "red", profile: "red" }]);
}, 120_000);
