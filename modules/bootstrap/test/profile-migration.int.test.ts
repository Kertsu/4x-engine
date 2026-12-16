import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assignWorld } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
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
    for (const file of history.slice(migration)) {
        await db.execute(await readFile(join(migrations, file), "utf8"));
    }

    const ids = [1, 2, 3, 4].map((index) => `00000000-0000-0000-0000-00000000000${index}`);
    const transactions = new PgUnitOfWork(db);
    const profiles = await transactions.run(async ({ bases }) => {
        const names = [];
        for (const id of ids) {
            names.push((await bases.findById(id))?.profile.name);
        }
        return names;
    });
    expect(profiles).toEqual(["Élan", "élan#3", "Élan#2", "Élan"]);
    await expect(
        transactions.run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(ids[1]))!;
            await bases.update({ ...base, profile: { ...base.profile, name: " éLAN " } });
        })
    ).rejects.toMatchObject({ code: "NAME_TAKEN" });

    const instant = new Date("2030-01-01T00:00:00Z");
    const move = (id: string, worldId: string) =>
        transactions.run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(id))!;
            await bases.update(assignWorld(base, worldId, instant));
        });
    await move(ids[3], "first");
    await move(ids[3], "second");
    const moved = await transactions.run(({ bases }) => bases.findById(ids[3]));
    expect(moved?.worlds.find((stint) => stint.leftAt === null)?.worldId).toBe("second");
    await expect(move(ids[0], "second")).rejects.toMatchObject({ code: "NAME_TAKEN" });
}, 120_000);
