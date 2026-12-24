import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrations = fileURLToPath(new URL("../../persistence/drizzle", import.meta.url));

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

const TIME = "'2026-01-01T00:00:00Z'";

/** A database as the version before the migration left it, with a base in each of its worlds. */
async function databaseBefore({ worldCount }: { worldCount: number }) {
    const database = connectForTest(await postgres.createDatabase());
    const history = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    const migration = history.findIndex((name) => name.endsWith("_rankings_per_world.sql"));
    expect(migration).toBeGreaterThan(0);
    for (const file of history.slice(0, migration)) {
        await database.execute(await readFile(join(migrations, file), "utf8"));
    }

    const bases: Array<{ id: string; worldId: string }> = [];
    for (let number = 1; number <= worldCount; number++) {
        const [id, worldId] = [randomUUID(), randomUUID()];
        await database.execute(`
            insert into worlds (id, number, name, opened_at)
                values ('${worldId}', ${number}, 'World ${number}', ${TIME});
            insert into accounts (id, created_at) values ('${id}', ${TIME});
            insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                    resources_at, buildings, x, y, version)
                values ('${id}', '${id}', '${worldId}', '${worldId}', 'base', '{}', ${TIME}, '{}',
                    0, 0, 1);
        `);
        bases.push({ id, worldId });
    }

    return {
        database,
        bases,
        migrate: async () =>
            database.execute(await readFile(join(migrations, history[migration]), "utf8")),
    };
}

/** Freezes a ranking as the version before did: every world's entries together. */
const insertRanking = (database: Connection["db"], scope: string, ids: Array<string>) =>
    database.execute(
        ids
            .map(
                (id, index) => `
                    insert into event_rankings (window_id, scope, rank, id, points, claim_ends_at)
                    values ('window', '${scope}', ${index + 1}, '${id}', ${10 - index}, ${TIME});`
            )
            .join("")
    );

const rankingsOf = async (database: Connection["db"]) =>
    (
        await database.execute(`
            select scope, rank, id, points::int as points, world_id as "worldId"
            from event_rankings order by scope, rank
        `)
    ).rows;

/** The row that insertRanking's entry at `index` has after the migration. */
const rank = (scope: string, index: number, id: string, worldId: string) => ({
    scope,
    rank: index + 1,
    id,
    points: 10 - index,
    worldId,
});

it("keeps every frozen rank and all points, with the world each belongs to", async () => {
    const { database, bases, migrate } = await databaseBefore({ worldCount: 2 });
    const [first, second] = bases;
    // One alliance is still there; of each other one, only one thing is left that names a base.
    const [standing, left, scored, claimed, paid] = Array.from({ length: 5 }, () => randomUUID());
    await insertRanking(database, "personal", [second.id, first.id]);
    await insertRanking(database, "alliance", [standing, left, scored, claimed, paid]);
    await insertRanking(database, "world", [first.worldId, second.worldId]);
    await database.execute(`
        insert into alliances (id, world_id, name, leader_base_id, created_at)
            values ('${standing}', '${second.worldId}', 'standing', '${second.id}', ${TIME});
        insert into alliance_memberships (base_id, alliance_id, joined_at, left_at)
            values ('${second.id}', '${left}', ${TIME}, ${TIME});
        insert into event_progress (base_id, window_id, points, delivered)
            values ('${first.id}', 'window', 5, false), ('${second.id}', 'window', 6, false);
        insert into event_alliance_points (base_id, window_id, alliance_id, window_ends_at, points)
            values ('${second.id}', 'window', '${scored}', ${TIME}, 7);
        insert into event_claims (base_id, window_id, scope, tier, alliance_id)
            values ('${second.id}', 'window', 'alliance', 0, '${claimed}');
        insert into prizes (id, base_id, kind, source_id, details, reward, created_at)
            values (gen_random_uuid(), '${second.id}', 'event.ranked', 'window',
                '{"allianceId": "${paid}"}', '{}', ${TIME});
    `);

    await migrate();

    expect(await rankingsOf(database)).toEqual([
        ...[standing, left, scored, claimed, paid].map((id, index) =>
            rank("alliance", index, id, second.worldId)
        ),
        rank("personal", 0, second.id, second.worldId),
        rank("personal", 1, first.id, first.worldId),
        rank("world", 0, first.worldId, first.worldId),
        rank("world", 1, second.worldId, second.worldId),
    ]);
    const { rows: points } = await database.execute(`
        select base_id as id, world_id as "worldId", points::int as points from event_progress
        union all select base_id, world_id, points::int from event_alliance_points
        order by points
    `);
    expect(points).toEqual([
        { ...first, points: 5 },
        { ...second, points: 6 },
        { ...second, points: 7 },
    ]);
});

it("refuses a rank whose world nothing tells, and names it, unless there is one world", async () => {
    const gone = randomUUID();
    const several = await databaseBefore({ worldCount: 2 });
    await insertRanking(several.database, "alliance", [gone]);
    await expect(several.migrate()).rejects.toMatchObject({
        cause: { message: expect.stringContaining(`alliance ${gone}`) },
    });
    // Nothing of it stays, and it runs once the row is gone, as the message says.
    const { rows } = await several.database.execute("select * from event_rankings");
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("world_id");
    await several.database.execute("delete from event_rankings");
    await several.migrate();

    const single = await databaseBefore({ worldCount: 1 });
    await insertRanking(single.database, "alliance", [gone]);
    await single.migrate();
    expect(await rankingsOf(single.database)).toMatchObject([
        { id: gone, worldId: single.bases[0].worldId },
    ]);
});

it("tells a disbanded alliance's world by the facts its members scored with", async () => {
    const { database, bases, migrate } = await databaseBefore({ worldCount: 2 });
    const gone = randomUUID();
    await insertRanking(database, "alliance", [gone]);
    // All that cleanup leaves: every fact is an analytics event too, and those are never deleted.
    await database.execute(`
        insert into analytics_events (id, kind, occurred_at, account_id, base_id, world_id,
                alliance_id, pack_version, attributes)
            values (gen_random_uuid(), 'resource.gathered', ${TIME}, '${bases[1].id}',
                '${bases[1].id}', '${bases[1].worldId}', '${gone}', '1', '{}');
    `);

    await migrate();

    expect(await rankingsOf(database)).toMatchObject([{ id: gone, worldId: bases[1].worldId }]);
});

it("waits for a cleanup of the version before, which takes the tables in another order", async () => {
    const { database, bases, migrate } = await databaseBefore({ worldCount: 1 });
    await database.execute(`
        insert into event_progress (base_id, window_id, points, delivered)
            values ('${bases[0].id}', 'window', 1, true);
        insert into event_alliance_points (base_id, window_id, alliance_id, window_ends_at, points)
            values ('${bases[0].id}', 'window', '${randomUUID()}', ${TIME}, 1);
    `);

    let migration: Promise<unknown> | undefined;
    await database.transaction(async (cleanup) => {
        // As PgUnitOfWork begins, and PgEventRepository.deleteProgress goes on.
        await cleanup.execute("select pg_advisory_xact_lock_shared(4000000001)");
        await cleanup.execute("delete from event_alliance_points");
        migration = migrate();
        migration.catch(() => {});
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        await cleanup.execute("delete from event_progress");
    });

    await migration;
    expect((await database.execute("select world_id from event_progress")).rows).toEqual([]);
});

it("gives points from a server of the version before their world, and refuses its freeze", async () => {
    const { database, bases, migrate } = await databaseBefore({ worldCount: 2 });
    await migrate();

    for (const points of [1, 2]) {
        for (const { id } of bases) {
            // As that version saves them: added, or changed when they are there.
            await database.execute(`
                insert into event_progress (base_id, window_id, points, delivered)
                    values ('${id}', 'window', ${points}, false)
                    on conflict (base_id, window_id) do update set points = ${points};
                insert into event_alliance_points
                        (base_id, window_id, alliance_id, window_ends_at, points)
                    values ('${id}', 'window', '${id}', ${TIME}, ${points})
                    on conflict (base_id, window_id, alliance_id) do update set points = ${points};
            `);
        }
    }

    for (const table of ["event_progress", "event_alliance_points"]) {
        const { rows } = await database.execute<{ id: string }>(
            `select base_id as id, world_id as "worldId", points::int as points from ${table}`
        );
        expect(rows.toSorted((left, right) => (left.id < right.id ? -1 : 1))).toEqual(
            bases
                .map((base) => ({ ...base, points: 2 }))
                .toSorted((left, right) => (left.id < right.id ? -1 : 1))
        );
    }
    await expect(insertRanking(database, "personal", [bases[0].id])).rejects.toMatchObject({
        cause: { column: "world_id" },
    });
});
