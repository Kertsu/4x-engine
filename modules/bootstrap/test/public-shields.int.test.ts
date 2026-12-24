import { rm } from "node:fs/promises";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type MapView,
    type PublicProfileView,
} from "@4x-engine/application";
import { addSeconds, type Base } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { connectRecordingPlans, nodesOf, sendPlansAsNotices } from "./query-plans.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Every player here signs up from the same address. */
const UNLIMITED = { requestsPerMinute: 0, newAccountsPerHour: 0 };
const PROTECTED_SECONDS = 3600;
const shield = { grants: { shield: 1 } };
const step = { buildSeconds: 60 };
const study = { researchSeconds: 60 };
const base = { grants: { marches: 1000 } };

const plain = {
    resources: [{ id: "wood", starting: 100, defaultStorage: 1000 }],
    buildings: [
        { id: "hall", startingLevel: 1, levels: [step, step, step], slots: [{}, {}] },
        { id: "wall", levels: [step, step, step] },
    ],
    units: [{ id: "guard", trainSeconds: 1, trainedIn: "hall", stats: { hp: 1, atk: 1, load: 1 } }],
    research: [{ id: "warding", levels: [study, study] }],
    // So slow that no march of a test lands in its days: a landing would save its target.
    map: { width: 200, height: 200, secondsPerTile: 1e6, baseSize: 1, spawns: [], nodes: [] },
    chat: { direct: { postIntervalSeconds: 0 } },
    base,
};
const ward = { id: "ward", effect: { type: "perk", seconds: 60, ...shield } };
/** Every source of a shield; the wall and the warding give theirs at level 2 only. */
const every = {
    ...plain,
    buildings: [
        plain.buildings[0],
        { id: "wall", levels: [step, { ...step, ...shield }, step], slots: [{}, {}] },
    ],
    research: [{ id: "warding", levels: [study, { ...study, ...shield }] }],
    items: [ward],
    roles: [{ id: "warden", ...shield }, { id: "scholar" }],
    vip: { levels: [{ points: 0 }, { points: 10, ...shield }] },
    base: {
        ...base,
        beginnerProtection: {
            seconds: PROTECTED_SECONDS,
            untilBuilding: { buildingId: "hall", level: 3 },
        },
    },
};

const start = new Date("2026-01-01T00:00:00Z");
let now = start;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    database = connect(databaseUrl);
    await runMigrations(database.db);
    await openFirstWorld(database.db, now);
    transactions = new PgUnitOfWork(database.db);
    app = await serverWith(every);
});

afterAll(async () => {
    await app?.close();
    await database?.close();
    await postgres?.stop();
});

/** A server of a pack with these files, on the shared database unless `pool` is of another. */
async function serverWith(files: object, pool: Connection["db"] = database.db) {
    const directory = await createPack({ ...files });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(pool),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        return withActionKeys(buildApi(services, { ...TEST_API, authRateLimits: UNLIMITED }));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/** Saves `changes` to the player's base. */
const change = ({ id }: Player, changes: Partial<Base>) =>
    transactions.run(async ({ bases }) => {
        const saved = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...saved, ...changes });
    });

/** A base with an army and no beginner protection, so without a shield, with these changes. */
async function player(changes: Partial<Base> = {}): Promise<Player> {
    const founded = await foundPlayer(app);
    await change(founded, { foundedAt: null, units: { guard: 1000 }, ...changes });
    return founded;
}

const versionOf = async ({ id }: Player) =>
    (await transactions.run(({ bases }) => bases.findVersion(id)))!.version;

async function read<Answer>(viewer: Player, url: string, on = app): Promise<Answer> {
    const answer = await on.inject({ url, headers: viewer.headers });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json<Answer>();
}

async function mapOf(viewer: Player, { on = app, rectangle = "" } = {}): Promise<MapView> {
    const { rows } = await database.db.execute<{ id: string }>("select id from worlds");
    return read(viewer, `/map?worldId=${rows[0].id}${rectangle}`, on);
}

/** Whether `target` is shielded in each view: the whole map, its tile alone, and its profile. */
async function shownTo(viewer: Player, target: Player, on = app) {
    const whole = (await mapOf(viewer, { on })).bases.find(({ id }) => id === target.id)!;
    const rectangle = `&x=${whole.x}&y=${whole.y}&width=1&height=1`;
    const [alone] = (await mapOf(viewer, { on, rectangle })).bases;
    const profile = await read<PublicProfileView>(viewer, `/bases/${target.id}/profile`, on);

    expect([alone.shielded, profile.shielded]).toEqual([whole.shielded, whole.shielded]);
    return whole.shielded;
}

/** Whether a real attack on `target` is refused now because of a shield. */
async function refusesAttack(attacker: Player, target: Player, on = app): Promise<boolean> {
    const sent = await on.inject({
        method: "POST",
        url: `/bases/${attacker.id}/marches`,
        headers: attacker.headers,
        payload: { baseId: target.id, army: { guard: 1 } },
    });
    if (sent.statusCode === 201) {
        return false;
    }
    expect(sent.json()).toMatchObject({ error: "TARGET_SHIELDED" });
    return true;
}

const seconds = (count: number) => addSeconds(now, count);
const minutes = (count: number) => seconds(60 * count);
const wardUntil = (endsAt: Date) => [{ itemId: "ward", startedAt: now, endsAt }];
const build = (buildingId: string, targetLevel: number, endsAt: Date, slot = 0) => ({
    id: crypto.randomUUID(),
    buildingId,
    slot,
    targetLevel,
    startedAt: now,
    endsAt,
});
const research = (targetLevel: number, endsAt: Date) => ({
    id: crypto.randomUUID(),
    researchId: "warding",
    targetLevel,
    startedAt: now,
    endsAt,
});

it.each<[string, () => Partial<Base>]>([
    ["a perk", () => ({ perks: wardUntil(seconds(60)) })],
    ["beginner protection", () => ({ foundedAt: now })],
    ["a building", () => ({ buildings: { hall: [1, 0], wall: [2] } })],
    ["research", () => ({ research: { warding: 2 } })],
    ["a role", () => ({ role: "warden" })],
    ["a VIP level", () => ({ vipPoints: 10 })],
])("shows a base with a shield from %s, on the map and in its profile", async (_, changes) => {
    const [viewer, target] = [await player(), await player(changes())];
    expect(await shownTo(viewer, target)).toBe(true);
    expect(await refusesAttack(viewer, target)).toBe(true);
});

it("shows a base without any as not shielded, with the same fields", async () => {
    const [viewer, open, shielded] = [
        await player(),
        await player({ role: "scholar", vipPoints: 9, buildings: { hall: [3, 0], wall: [1] } }),
        await player({ foundedAt: now, perks: wardUntil(seconds(60)) }),
    ];
    expect(await shownTo(viewer, open)).toBe(false);
    expect(await refusesAttack(viewer, open)).toBe(false);

    const markers = (await mapOf(viewer)).bases;
    const fields = ["id", "homeWorldId", "x", "y", "profile", "shielded"];
    for (const { id } of [open, shielded]) {
        const marker = markers.find((entry) => entry.id === id)!;
        const profile = await read<PublicProfileView>(viewer, `/bases/${id}/profile`);
        expect(Object.keys(marker)).toEqual(fields);
        const { shielded: _, ...shared } = profile;
        expect(marker.profile).toEqual(shared);
        expect(Object.keys(profile)).toEqual([...Object.keys(marker.profile), "shielded"]);
    }
});

it("shows every base as shielded with a shield in base.json", async () => {
    const [viewer, target] = [await player(), await player()];
    const walled = await serverWith({ ...plain, base: { grants: { ...base.grants, shield: 1 } } });
    onTestFinished(() => walled.close());
    expect(await shownTo(viewer, target, walled)).toBe(true);
    expect(await refusesAttack(viewer, target, walled)).toBe(true);
});

it("follows a shield that starts or ends while nobody saves the base", async () => {
    const viewer = await player();
    const end = seconds(60);
    const cases: Array<[Partial<Base>, before: boolean]> = [
        [{ perks: wardUntil(end) }, true],
        [{ foundedAt: addSeconds(end, -PROTECTED_SECONDS) }, true],
        // Beginner protection ends with the hall's level 3, in any slot.
        [{ foundedAt: now, buildQueue: [build("hall", 3, end, 1)] }, true],
        [{ buildings: { hall: [1, 0], wall: [2] }, buildQueue: [build("wall", 3, end)] }, true],
        // The build is of the second wall: the first one never shields.
        [{ buildings: { hall: [1], wall: [1, 2] }, buildQueue: [build("wall", 3, end, 1)] }, true],
        [{ buildQueue: [build("wall", 2, end)] }, false],
        [{ researchQueue: [research(2, end)] }, false],
    ];
    const targets = await Promise.all(cases.map(([changes]) => player(changes)));
    const versions = await Promise.all(targets.map(versionOf));

    for (const [moment, isAfter] of [
        [new Date(end.getTime() - 1), false],
        [end, true],
        [addSeconds(end, 5 * 86_400), true],
    ] as const) {
        now = moment;
        for (const [index, target] of targets.entries()) {
            const expected = cases[index][1] !== isAfter;
            expect({ index, moment, shown: await shownTo(viewer, target) }).toEqual({
                index,
                moment,
                shown: expected,
            });
            expect(await refusesAttack(viewer, target)).toBe(expected);
        }
    }
    expect(await Promise.all(targets.map(versionOf))).toEqual(versions);
});

it("stays out of everything else that shows a profile", async () => {
    const [target, other] = [await player({ role: "warden" }), await player()];
    const allianceId = await allianceOf(target, other);
    const posted = await app.inject({
        method: "POST",
        url: `/bases/${target.id}/chat/direct/${other.id}/messages`,
        headers: target.headers,
        payload: { text: "hello" },
    });
    expect(posted.statusCode, posted.body).toBeLessThan(300);
    const renamed = await app.inject({
        method: "PATCH",
        url: `/bases/${target.id}/profile`,
        headers: target.headers,
        payload: {},
    });

    const answers = {
        own: await read(target, "/accounts/me/bases"),
        roster: await read(other, `/alliances/${allianceId}`),
        browser: await read(other, `/bases/${other.id}/alliances`),
        threads: await read(other, `/bases/${other.id}/chat/direct`),
        change: renamed.json(),
    };
    for (const [where, answer] of Object.entries(answers)) {
        const text = JSON.stringify(answer);
        expect({ where, shown: text.includes(target.id) }).toEqual({ where, shown: true });
        expect({ where, told: text.includes("shield") }).toEqual({ where, told: false });
    }
});

/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
function randomFrom(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return Math.floor((state / 0x80000000) * limit);
    };
}

it("agrees with a real attack at that moment on many random bases", async () => {
    const below = randomFrom(11);
    const pick = <Value>(...values: Array<Value>) => values[below(values.length)];
    const viewer = await player();
    const targets: Array<Player> = [];
    for (let index = 0; index < 80; index++) {
        const buildQueue = [
            ...pick([], [build("wall", 1, minutes(below(6)))]),
            ...pick([], [build("wall", 2, minutes(4 + below(9)))]),
            ...pick([], [build("wall", 3, minutes(8 + below(9)))]),
            ...pick([], [build("hall", 2 + below(2), minutes(below(16)), below(2))]),
        ];
        targets.push(
            await player({
                foundedAt: pick(null, null, addSeconds(minutes(below(16)), -PROTECTED_SECONDS)),
                beginnerProtectionForfeitedAt: pick(null, null, now),
                role: pick(null, null, null, null, "scholar", "warden"),
                vipPoints: pick(0, 0, 0, 0, 9, 10),
                perks: pick([], [], wardUntil(minutes(below(16)))),
                buildings: { hall: [1, pick(0, 0, 2)], wall: [below(2)] },
                buildQueue,
                research: { warding: below(2) },
                researchQueue: pick([], [], [research(2, minutes(5 + below(11)))]),
            })
        );
    }
    const versions = await Promise.all(targets.map(versionOf));

    const seen = { shielded: 0, open: 0, changed: 0 };
    const before = new Map<string, boolean>();
    for (const wait of [0, 5, 5, 5]) {
        now = minutes(wait);
        const attacker = await player();
        const markers = new Map((await mapOf(viewer)).bases.map((marker) => [marker.id, marker]));
        for (const [index, target] of targets.entries()) {
            const { shielded } = markers.get(target.id)!;
            const profile = await read<PublicProfileView>(viewer, `/bases/${target.id}/profile`);
            const refused = await refusesAttack(attacker, target);
            expect({ index, map: shielded, profile: profile.shielded }).toEqual({
                index,
                map: refused,
                profile: refused,
            });
            seen[shielded ? "shielded" : "open"]++;
            seen.changed += (before.get(target.id) ?? shielded) === shielded ? 0 : 1;
            before.set(target.id, shielded);
        }
    }

    // Both answers came up often, and many bases changed theirs while nobody saved them.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(20);
    expect(await Promise.all(targets.map(versionOf))).toEqual(versions);
});

it("reads only what the pack's shields need, in no more statements than without any", async () => {
    const viewer = await player();
    const recorded = connectForTest(databaseUrl);
    const statements: Array<string> = [];
    recorded.$client.on("connect", (client) => {
        const query = client.query.bind(client);
        vi.spyOn(client, "query").mockImplementation((...sent: Array<unknown>) => {
            const [statement] = sent;
            statements.push(String(Reflect.get(Object(statement), "text") ?? statement));
            return Reflect.apply(query, client, sent);
        });
    });
    const readsOf = async (files: object) => {
        const server = await serverWith(files, recorded);
        onTestFinished(() => server.close());
        // The first request also checks the session, with statements of its own.
        await mapOf(viewer, { on: server });
        statements.length = 0;
        await mapOf(viewer, { on: server });
        const count = statements.length;
        const map = statements.filter((text) => text.includes('"motto"'));
        await read(viewer, `/bases/${viewer.id}/profile`, server);
        const profile = statements.slice(count).filter((text) => text.includes('"motto"'));
        expect([map.length, profile.length]).toEqual([1, 1]);

        const parts = ["perks", "role", "founded_at", "buildings", "research", "queue_jobs"];
        const inBoth = parts.map((part) =>
            [map[0], profile[0]].map((text) => new RegExp(`"${part}"`).test(text))
        );
        expect(inBoth.every(([onMap, inProfile]) => onMap === inProfile)).toBe(true);
        return { count, parts: parts.filter((_, index) => inBoth[index][0]) };
    };

    const { count, ...none } = await readsOf(plain);
    expect(none.parts).toEqual([]);
    expect(await readsOf({ ...plain, items: [ward] })).toEqual({ count, parts: ["perks"] });
    expect(await readsOf({ ...plain, research: every.research })).toEqual({
        count,
        parts: ["research", "queue_jobs"],
    });
    expect(await readsOf(every)).toEqual({
        count,
        parts: ["perks", "role", "founded_at", "buildings", "research", "queue_jobs"],
    });
});

it("reads the jobs of the shown bases once, along their index", async () => {
    // A database of its own: a player among 3000 bases of another map, each with a running and a
    // finished build. Not analyzed, as right after many sign-ups.
    const url = await postgres.createDatabase();
    const { db, close } = connect(url);
    onTestFinished(close);
    await runMigrations(db);
    await openFirstWorld(db, now);
    const server = await serverWith(every, db);
    onTestFinished(() => server.close());
    const viewer = await foundPlayer(server);
    const jobs = [build("wall", 2, now), build("hall", 2, seconds(60))];
    const job = ({ buildingId, targetLevel, endsAt }: (typeof jobs)[number], position: number) =>
        `(id, 'build', ${position}, '${buildingId}', ${targetLevel},
            timestamptz '${now.toISOString()}', timestamptz '${endsAt.toISOString()}')`;
    await db.execute(`
        insert into worlds (id, number, name, opened_at)
        select gen_random_uuid(), 2, 'other', opened_at from worlds;
        create temporary table seeds as
        select gen_random_uuid() as id, number from generate_series(1, 3000) as number;
        insert into accounts (id, created_at) select id, now() from seeds;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
            resources_at, buildings, x, y, version)
        select seeds.id, seeds.id, worlds.id, worlds.id, 'seed ' || seeds.number, '{}', now(), '{}',
            seeds.number, 0, 1
        from seeds join worlds on worlds.number = 2;
        insert into queue_jobs (base_id, kind, position, target, amount, started_at, ends_at)
        select added.* from (select id from bases) as base
        cross join lateral (values ${jobs.map(job).join(", ")}) as added;
    `);
    await db.execute(`update bases set founded_at = null where id = '${viewer.id}'`);

    await sendPlansAsNotices(db, { analyze: true });
    const { database: recorded, plans } = connectRecordingPlans(url);
    const watched = await serverWith(every, recorded);
    onTestFinished(() => watched.close());
    const { rows } = await db.execute<{ id: string }>("select id from worlds where number = 1");
    const { bases } = await read<MapView>(viewer, `/map?worldId=${rows[0].id}`, watched);
    expect(bases).toEqual([expect.objectContaining({ id: viewer.id, shielded: true })]);

    const reads = plans.flatMap(nodesOf).filter((node) => node["Relation Name"] === "queue_jobs");
    expect(reads).toEqual([expect.objectContaining({ "Actual Rows": 2, "Actual Loops": 1 })]);
    expect(reads[0]["Node Type"]).not.toBe("Seq Scan");
});
