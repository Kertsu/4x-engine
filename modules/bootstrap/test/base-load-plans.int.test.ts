import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { createServices, DomainEventBus } from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { unbootedPack } from "./content-packs.js";
import {
    connectRecordingPlans,
    nodesOf,
    sendPlansAsNotices,
    type PlanNode,
} from "./query-plans.js";
import { TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

// Stopping a container that holds this much data can take longer than the default.
vi.setConfig({ hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** When the bases were last saved, and when one is loaded: what lies between is settled then. */
const savedAt = new Date("2026-01-01T00:00:00Z");
const after = (seconds: number) => addSeconds(savedAt, seconds);
const now = after(7200);

/** Enough that Postgres only reads a table in full when no index fits the query. */
const ROWS_PER_TABLE = 20_000;

/**
 * Other players' rows, one per filler, in every table a base load reads through an index. Half of
 * the fillers' times (`at`) are after `savedAt`, so a time alone never finds the few rows a query
 * needs.
 */
const FILLER_ROWS = {
    bases: `(id, account_id, home_world_id, map_world_id, name, resources, resources_at, buildings,
            x, y, version)
        select id, id, world_id, world_id, 'filler ' || i, '{}', at, '{}', -i, -i, 1`,
    base_profile_history: `(base_id, replaced_at, name, avatar) select id, at, 'old', 'old'`,
    queue_jobs: `(base_id, kind, position, target, amount, started_at, ends_at)
        select id, 'build', 0, 'storehouse', 1, at, at`,
    base_commanders: `(base_id, commander_id, unlocked_at) select id, 'warden', at`,
    quest_progress: `(base_id, quest_id, period_start, points, claimed_steps)
        select id, 'quest', at, '[]', '[]'`,
    marches: `(id, base_id, world_id, target_x, target_y, army, started_at, arrives_at, returns_at,
            returned)
        select other_id, id, world_id, 0, 0, '{}', at, at, at, false`,
    rallies: `(id, launch_id, world_id, alliance_id, target, leader_base_id, leader, started_at,
            launch_at, arrives_at)
        select other_id, id, world_id, alliance_id, '{}', id, '{}', at, at, at`,
    rally_joins: `(rally_id, base_id, march_id, deployment, started_at, reaches_leader_at,
            launched)
        select other_id, id, id, '{}', at, at, true`,
    base_attacks: `(march_id, defender_base_id, attacker_base_id, arrives_at, army, modifiers, load_percent,
            scheduled)
        select other_id, id, id, at, '{}', '[]', 0, true`,
    reinforcements: `(id, sender_base_id, host_base_id, army, modifiers, started_at, arrives_at,
            arrived)
        select other_id, id, id, '{}', '[]', at, at, true`,
    alliances: `(id, world_id, name, leader_base_id, created_at)
        select alliance_id, world_id, 'filler ' || i, id, at`,
    alliance_tag_history: `(alliance_id, replaced_at, tag) select alliance_id, at, 'OLD'`,
    alliance_memberships: `(base_id, alliance_id, joined_at) select id, alliance_id, at`,
    // Every other one is for another world alone, and still open.
    event_windows: `(id, template_id, starts_at, ends_at, created_at, world_ids)
        select other_id, 'gather-sprint', ended_at,
            case when i % 2 = 0 then at + interval '1 hour' else ended_at end, ended_at,
            case when i % 2 = 0 then array[other_id] end`,
    event_window_worlds: `(window_id, world_id, ends_at)
        select other_id, other_id, at + interval '1 hour'`,
    event_definitions: `(hash, definition) select 'filler-' || i, '{}'`,
    event_window_definitions: `(window_id, definition_hash) select other_id, 'filler-' || i`,
    event_progress: `(base_id, window_id, world_id, points, delivered)
        select id, other_id, world_id, 1, true`,
    event_claims: `(base_id, window_id, tier) select id, other_id, 0`,
    event_alliance_points: `(base_id, window_id, alliance_id, world_id, window_ends_at, points)
        select id, other_id, alliance_id, world_id, ended_at, 1`,
    event_world_points: `(base_id, window_id, world_id, points) select id, other_id, 'world', 1`,
    event_results: `(window_id, template_id, starts_at, ends_at, created_at, claim_ends_at, finalized_at)
        select other_id, 'gather-sprint', ended_at, ended_at, ended_at, at, at`,
    event_rankings: `(window_id, scope, world_id, rank, id, points, claim_ends_at)
        select other_id, 'alliance', world_id, 1, alliance_id, 1, at`,
    prizes: `(id, base_id, kind, source_id, details, reward, created_at, expires_at)
        select other_id, id, 'event.ranked', other_id, '{}', '{}', at, at`,
    // Nodes that others hold.
    map_points: `(world_id, point_id, as_of, "left", holder_march_id, holder)
        select world_id, 'node:filler-' || i, at, 1, other_id, '{}'`,
    // Other bases' arrivals, which the check for an overdue arrival of this base steps over.
    arrivals: `(id, kind, rank, due_at, world_id, point_id)
        select other_id, 'transfer', 60, at, world_id, 'spawn:filler-' || i`,
    arrival_bases: `(arrival_id, base_id, due_at, rank) select other_id, id, at, 60`,
};

/** The tables a base load reads in full, with or without an index. */
const READ_IN_FULL = [
    // Every settle needs all schedules with all their choices. Operators make only a few.
    "event_schedules",
    "event_slot_choices",
];

/**
 * Indexes a load may read a stretch of. Events for every world that haven't ended count for every
 * base, so it needs every row it finds there; finished ones, which only ever grow in number, come
 * before them. The same goes for the results of windows that ended within the longest claim period.
 */
const READ_BY_TIME = ["event_windows_every_world_idx", "event_results_ends_at_idx"];

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/** A busy base among many others, and the plans of what a connection to its database runs. */
async function recordPlans(options?: Parameters<typeof sendPlansAsNotices>[1]) {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    await openFirstWorld(setup, savedAt);
    const base = await insertBusyBase(setup);
    await insertFillerRows(setup);
    await sendPlansAsNotices(setup, options);

    return { ...connectRecordingPlans(databaseUrl), base };
}

it("loads a base without reading a table in full", async () => {
    const { database, plans, base } = await recordPlans();
    const unitOfWork = new PgUnitOfWork(database);
    const { bases } = createServices({
        pack: loadContentPack(contentPackDir),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork,
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        receiptProviders: new Map(),
    });
    await bases.getBase(base.accountId, base.id);
    await unitOfWork.run((repositories) => repositories.bases.findByIdForUpdate(base.id));

    const nodes = plans.flatMap(nodesOf);
    const tables = nodes.flatMap((node) => node["Relation Name"] ?? []);
    // Otherwise a query didn't run, and its plan wasn't checked.
    expect(new Set(tables)).toEqual(new Set([...Object.keys(FILLER_ROWS), ...READ_IN_FULL]));
    // A bitmap index scan only names its index.
    const readInFull = nodes
        .filter(readsInFull)
        .map((node) => node["Relation Name"] ?? node["Index Name"]);
    expect(nodes.map((node) => node["Index Name"])).toEqual(expect.arrayContaining(READ_BY_TIME));
    expect(new Set(readInFull)).toEqual(new Set(READ_IN_FULL));
}, 120_000);

it("reads the commanders of a base once, however many reinforcements it has", async () => {
    const { database, plans, base } = await recordPlans({ analyze: true });
    const stationed = await database.select().from(schema.reinforcements);
    const { id: _, ...stay } = stationed.find(({ hostBaseId }) => hostBaseId === base.id)!;
    await database
        .insert(schema.reinforcements)
        .values([1, 2, 3].map(() => ({ ...stay, id: randomUUID() })));
    plans.length = 0;

    const loaded = await new PgUnitOfWork(database).run(({ bases }) => bases.findById(base.id));

    expect(loaded!.reinforcements.length).toBeGreaterThan(3);
    const reads = plans
        .flatMap(nodesOf)
        .filter((node) => node["Relation Name"] === "base_commanders");
    expect(reads.map((node) => node["Actual Loops"])).toEqual([1]);
}, 120_000);

it("finds who is in a march's attack without reading a table in full", async () => {
    const { database, plans, base } = await recordPlans();
    const stationed = (await database.select().from(schema.reinforcements)).find(
        ({ hostBaseId }) => hostBaseId === base.id
    )!;
    const incoming = (await database.select().from(schema.baseAttacks)).find(
        ({ defenderBaseId, rallyId }) => defenderBaseId === base.id && !rallyId
    )!;
    plans.length = 0;

    await new PgUnitOfWork(database).run(async ({ attacks, reinforcements }) => {
        const { marchId, attackerBaseId } = incoming;
        expect(await attacks.defendingAllyIds(marchId)).toEqual([stationed.senderBaseId]);
        expect(await attacks.targetIds(attackerBaseId, marchId)).toEqual([]);
        expect(await reinforcements.hostsOf([stationed.senderBaseId])).toEqual([base.id]);
    });

    const nodes = plans.flatMap(nodesOf);
    expect(nodes.map((node) => node["Relation Name"])).toEqual(
        expect.arrayContaining(["base_attacks", "marches", "reinforcements"])
    );
    expect(nodes.filter(readsInFull)).toEqual([]);
}, 120_000);

/**
 * An index without a value to look up is no better than no index: Postgres then walks all of it, or
 * all rows in a stretch of time, whoever they belong to.
 */
function readsInFull(node: PlanNode): boolean {
    const type = node["Node Type"];
    const usesIndex = type.startsWith("Index") || type === "Bitmap Index Scan";

    return (
        type === "Seq Scan" ||
        (usesIndex &&
            !READ_BY_TIME.includes(node["Index Name"]!) &&
            !node["Index Cond"]?.includes(" = "))
    );
}

/** Fills the tables and lets Postgres count them, as it does by itself on a running server. */
async function insertFillerRows(database: Connection["db"]) {
    await database.execute(`
        create table fillers as
            select i, gen_random_uuid() as id, gen_random_uuid() as other_id,
                gen_random_uuid() as alliance_id, (select id from worlds) as world_id,
                timestamptz '${savedAt.toISOString()}'
                    + (i - ${ROWS_PER_TABLE / 2}) * interval '1 second' as at,
                timestamptz '${savedAt.toISOString()}' - i * interval '1 hour' as ended_at
            from generate_series(1, ${ROWS_PER_TABLE}) i;
        insert into accounts (id, created_at) select id, at from fillers;
    `);
    for (const [table, rows] of Object.entries(FILLER_ROWS)) {
        await database.execute(`insert into ${table} ${rows} from fillers`);
    }
    await database.execute("analyze");
}

/**
 * A base whose load runs every query there is: it rallies on a base and is rallied on, joins a
 * rally on a spawn, has a march's attack on its way to it, gathers, reinforces and is reinforced,
 * and is in an alliance that has points in a running and in a finished event.
 */
async function insertBusyBase(database: Connection["db"]) {
    const [world] = await database.select().from(schema.worlds);
    const [base, ally, enemy] = ["base", "ally", "enemy"].map((name, index) => ({
        id: randomUUID(),
        accountId: randomUUID(),
        homeWorldId: world.id,
        mapWorldId: world.id,
        name,
        resources: {},
        resourcesAt: savedAt,
        buildings: {},
        x: index * 2,
        y: 0,
        version: 1,
    }));
    const bases = [base, ally, enemy];
    await database
        .insert(schema.accounts)
        .values(bases.map(({ accountId, name }) => ({ id: accountId, name, createdAt: savedAt })));
    await database.insert(schema.bases).values(bases);

    const allianceId = randomUUID();
    const founded = after(-9000);
    await database.insert(schema.alliances).values({
        id: allianceId,
        worldId: world.id,
        name: "allies",
        leaderBaseId: ally.id,
        createdAt: founded,
    });
    await database
        .insert(schema.allianceMemberships)
        .values([base, ally].map(({ id }) => ({ baseId: id, allianceId, joinedAt: founded })));

    await insertTravel(database, { base, ally, enemy, allianceId });
    await insertEvents(database, { base, ally, allianceId });
    // On its way, due after the load: the base has nothing overdue.
    const arrivalId = randomUUID();
    const dueAt = addSeconds(now, 60);
    await database
        .insert(schema.arrivals)
        .values({ id: arrivalId, kind: "transfer", rank: 60, dueAt });
    await database
        .insert(schema.arrivalBases)
        .values({ arrivalId, baseId: base.id, dueAt, rank: 60 });

    return base;
}

type Ids = { id: string };

async function insertTravel(
    database: Connection["db"],
    {
        base,
        ally,
        enemy,
        allianceId,
    }: { base: Ids & { mapWorldId: string }; ally: Ids; enemy: Ids; allianceId: string }
) {
    const worldId = base.mapWorldId;
    const trip = { startedAt: after(-60), arrivesAt: after(600) };
    const returnsAt = after(1200);
    const force = { army: { "unit-a": 1 }, modifiers: [] };
    const march = {
        ...trip,
        ...force,
        baseId: base.id,
        worldId,
        targetX: 10,
        targetY: 10,
        returnsAt,
        returned: false,
    };

    const spawn = { spawnId: "spawn-1", encounterId: "encounter-a", level: 1 };
    const rally = { rallyId: randomUUID(), rallyLaunchAt: after(60) };
    const [ownRallyId, enemyRallyId] = [randomUUID(), randomUUID()];
    const [rallying, gathering] = await database
        .insert(schema.marches)
        .values([
            {
                ...march,
                id: randomUUID(),
                ...spawn,
                ...rally,
                // It has landed and comes home, so its report names who was in the rally.
                rallyParticipantBaseIds: [ally.id, base.id],
                result: { outcome: "no-target" },
            },
            {
                ...march,
                id: randomUUID(),
                nodeId: "node-1",
                // Its gathering isn't over.
                returnsAt: addSeconds(now, 60),
                gather: { loadPercent: 0, speedPercent: 0, holds: true },
            },
            {
                ...march,
                id: ownRallyId,
                targetBaseId: enemy.id,
                rallyId: ownRallyId,
                rallyLaunchAt: rally.rallyLaunchAt,
            },
        ])
        .returning();

    const deployment = { ...force, origin: { x: 0, y: 0 } };
    const gathered = {
        ...trip,
        worldId,
        allianceId,
        leader: deployment,
        launchAt: rally.rallyLaunchAt,
    };
    const position = { x: 10, y: 10 };
    await database.insert(schema.rallies).values([
        {
            ...gathered,
            id: rally.rallyId,
            launchId: randomUUID(),
            launched: true,
            target: { ...spawn, position },
            leaderBaseId: ally.id,
        },
        {
            ...gathered,
            id: ownRallyId,
            launchId: randomUUID(),
            launched: true,
            target: { baseId: enemy.id, position },
            leaderBaseId: base.id,
        },
        {
            ...gathered,
            id: enemyRallyId,
            launchId: randomUUID(),
            launched: true,
            target: { baseId: base.id, position },
            leaderBaseId: enemy.id,
        },
    ]);
    await database.insert(schema.rallyJoins).values({
        rallyId: rally.rallyId,
        baseId: base.id,
        marchId: rallying.id,
        deployment,
        startedAt: trip.startedAt,
        reachesLeaderAt: savedAt,
        launched: true,
    });
    await database.insert(schema.mapPoints).values({
        worldId,
        pointId: "node:node-1",
        asOf: savedAt,
        left: 300,
        holderMarchId: gathering.id,
        holder: {
            marchId: gathering.id,
            baseId: base.id,
            endId: randomUUID(),
            modifiers: force.modifiers,
            survivors: force.army,
            losses: {},
            loads: { "unit-a": 100 },
            loadPercent: 0,
            speedPercent: 0,
            capacity: 100,
            carried: 0,
            since: savedAt.toISOString(),
            resource: "beta",
            ratePerHour: 1,
            respawnSeconds: 600,
        },
    });
    const { arrivesAt } = trip;
    await database.insert(schema.baseAttacks).values([
        {
            marchId: ownRallyId,
            rallyId: ownRallyId,
            defenderBaseId: enemy.id,
            attackerBaseId: base.id,
            arrivesAt,
            scheduled: true,
        },
        {
            marchId: enemyRallyId,
            rallyId: enemyRallyId,
            defenderBaseId: base.id,
            attackerBaseId: enemy.id,
            arrivesAt,
            scheduled: true,
        },
        {
            ...force,
            loadPercent: 0,
            marchId: randomUUID(),
            defenderBaseId: base.id,
            attackerBaseId: enemy.id,
            // Due after the load, as the base has nothing overdue.
            arrivesAt: addSeconds(now, 60),
            scheduled: true,
        },
    ]);

    const stay = { ...trip, ...force, arrived: true };
    await database.insert(schema.reinforcements).values([
        { ...stay, id: randomUUID(), senderBaseId: base.id, hostBaseId: ally.id },
        { ...stay, id: randomUUID(), senderBaseId: ally.id, hostBaseId: base.id },
    ]);
}

async function insertEvents(
    database: Connection["db"],
    { base, ally, allianceId }: { base: Ids; ally: Ids; allianceId: string }
) {
    const [{ id: worldId }] = await database.select().from(schema.worlds);
    const event = { templateId: "gather-sprint", createdAt: after(-9000) };
    const running = { ...event, id: randomUUID(), startsAt: after(-60), endsAt: after(3540) };
    const finished = { ...event, id: randomUUID(), startsAt: after(-3700), endsAt: after(-100) };
    await database.insert(schema.eventWindows).values([running, finished]);

    const scores = [running, finished].flatMap((window) =>
        [base, ally].map(({ id }) => ({ baseId: id, windowId: window.id, worldId, points: 20 }))
    );
    await database
        .insert(schema.eventProgress)
        .values(scores.map((score) => ({ ...score, delivered: false })));
    await database.insert(schema.eventAlliancePoints).values(
        scores.map((score) => ({
            ...score,
            allianceId,
            windowEndsAt: score.windowId === running.id ? running.endsAt : finished.endsAt,
        }))
    );
    const { id: windowId, ...times } = finished;
    const claimEndsAt = after(3500);
    await database
        .insert(schema.eventResults)
        .values({ windowId, ...times, claimEndsAt, finalizedAt: finished.endsAt });
    await database.insert(schema.eventRankings).values({
        windowId,
        scope: "alliance",
        worldId,
        rank: 1,
        id: allianceId,
        points: 40,
        claimEndsAt,
    });
    await database.insert(schema.eventSchedules).values({
        ...event,
        id: randomUUID(),
        anchorAt: after(-60),
        periodSeconds: 86_400,
        slots: [{ offsetSeconds: 0 }],
    });
}
