import { rm } from "node:fs/promises";

import { createServices, DomainEventBus } from "@4x-engine/application";
import type { PowerPlace } from "@4x-engine/core";
import { openFirstWorld, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { connectRecordingPlans, nodesOf, sendPlansAsNotices } from "./query-plans.js";
import { TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const now = new Date("2026-01-01T00:00:00Z");

/** Per world. Enough that Postgres only reads a table in full when no index fits the query. */
const BASES = 20_000;
/** Per world; every base is in one. */
const ALLIANCES = 1000;
const PAGE_SIZE = 50;
const INDEX = "bases_home_world_power_idx";

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
});

afterAll(() => postgres?.stop());

/** The id of the base with the power `index`, whose account has the same one. */
const baseIdOf = (index: number) => `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;

/** Two worlds of bases, whose powers go from 1 up in the first and are all different. */
async function databaseWithBases(): Promise<string> {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    await openFirstWorld(setup, now);
    await setup.execute(`
        insert into worlds (id, number, name, opened_at) values (gen_random_uuid(), 2, 'Two', now());
        create table seeds as
            select i, worlds.id as world_id, ('00000000-0000-4000-8000-'
                || lpad((i + (number - 1) * ${BASES})::text, 12, '0'))::uuid as id
            from generate_series(1, ${BASES}) i, worlds;
        insert into accounts (id, created_at) select id, now() from seeds;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                resources_at, buildings, x, y, version, power, power_as_of)
            select id, id, world_id, world_id, 'base ' || i, '{}', now(), '{}', i, i, 1, i, now()
            from seeds;
        create table founded as
            select i, id as leader_id, world_id, gen_random_uuid() as id from seeds where i <= ${ALLIANCES};
        insert into alliances (id, world_id, name, leader_base_id, created_at)
            select id, world_id, 'alliance ' || i, leader_id, now() from founded;
        insert into alliance_memberships (base_id, alliance_id, joined_at)
            select seeds.id, founded.id, now() from seeds
            join founded on founded.world_id = seeds.world_id
                and founded.i = (seeds.i - 1) % ${ALLIANCES} + 1;
    `);
    // What an index-only scan needs, and autovacuum does later.
    await setup.execute("vacuum analyze");
    await sendPlansAsNotices(setup, { analyze: true });

    return databaseUrl;
}

/** The services on the database, and the plans of the queries they run. */
async function servicesOn(databaseUrl: string) {
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const directory = await createPack({
        resources: [{ id: "supply", defaultStorage: 100 }],
        buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }] }],
    });
    onTestFinished(() => rm(directory, { force: true, recursive: true }));
    const services = createServices({
        pack: loadContentPack(directory),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(database),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });

    return { services, plans };
}

it("reads the rows of a page of bases only, and counts those before it in the index", async () => {
    const { services, plans } = await servicesOn(await databaseWithBases());
    const read = async (after?: PowerPlace) => {
        plans.length = 0;
        const own = baseIdOf(10);
        const page = await services.powerLeaderboard.rankBases(own, own, after);
        return { page, nodes: plans.flatMap(nodesOf) };
    };

    const first = await read();
    const half = BASES / 2;
    const far = await read({ id: baseIdOf(half), points: String(half), reachedAt: null });

    expect(first.page.entries[0]).toMatchObject({ rank: 1, power: BASES });
    expect(far.page.entries[0]).toMatchObject({ rank: half + 2, power: half - 1 });
    for (const { page, nodes } of [first, far]) {
        expect(page.entries).toHaveLength(PAGE_SIZE);
        expect(page.me).toMatchObject({ rank: BASES - 9, power: 10 });
        const reads = nodes.filter((node) => node["Relation Name"] === "bases");
        const counts = reads.filter((node) => node["Node Type"] === "Index Only Scan");
        expect(counts.length).toBeGreaterThan(0);
        expect(new Set(counts.map((node) => node["Index Name"]))).toEqual(new Set([INDEX]));
        for (const node of reads.filter((scan) => !counts.includes(scan))) {
            expect(node["Node Type"], JSON.stringify(node)).toBe("Index Scan");
            const rows = (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0);
            // The sort of equals reads a little ahead.
            expect(rows * (node["Actual Loops"] ?? 1), JSON.stringify(node)).toBeLessThanOrEqual(
                2 * PAGE_SIZE
            );
        }
    }
});

it("sums the alliances up from the index, without a base's row or another world's", async () => {
    const { services, plans } = await servicesOn(await databaseWithBases());
    const own = baseIdOf(10);

    const { entries, me } = await services.powerLeaderboard.rankAlliances(own, own);

    // Those of the bases 1000, 2000, ... to 20,000.
    expect(entries[0]).toMatchObject({ rank: 1, power: 210_000 });
    expect(me).toMatchObject({ rank: ALLIANCES - 9 });
    const summed = plans
        .flatMap(nodesOf)
        .filter((node) => node["Relation Name"] === "bases" && (node["Actual Rows"] ?? 0) > 1);
    expect(summed).toMatchObject([
        { "Node Type": "Index Only Scan", "Index Name": INDEX, "Actual Rows": BASES },
    ]);
});
