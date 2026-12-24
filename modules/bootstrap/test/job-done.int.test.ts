import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus } from "@4x-engine/application";
import type { Base, QueueKind } from "@4x-engine/core";
import {
    activatePack,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadPack } from "../src/app.js";
import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { copyFixturePack, copyPack } from "./content-packs.js";
import { FakeNotificationAdapter } from "./fake-notification-adapter.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00Z");
const SECONDS_PER_HELP = 30;
const PLENTY = 1_000_000;

type Entry = Record<string, unknown>;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** With job.done, and room for several jobs of each kind. */
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);

/** Changes the entries in a file of the pack in `directory`. */
async function changeEntries(
    directory: string,
    file: string,
    change: (entries: Array<Entry>) => Array<Entry>
) {
    const path = join(directory, file);
    await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))));
}

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const files = {
        "notifications.json": { triggers: { "job.done": {} } },
        // Without the fixture's cooldown for joining alliances.
        "base.json": {
            allianceBuildHelp: { secondsPerHelp: SECONDS_PER_HELP, maxHelpers: 5 },
            grants: { buildQueues: 4, trainingQueues: 3, researchQueues: 3, marches: 2 },
        },
    };
    for (const [file, contents] of Object.entries(files)) {
        await writeFile(join(packDir, file), JSON.stringify(contents));
    }
    await changeEntries(packDir, "resources.json", (resources) =>
        resources.map((resource) => ({ ...resource, starting: PLENTY, defaultStorage: PLENTY }))
    );
    await changeEntries(packDir, "buildings.json", (buildings) => [
        ...buildings,
        { id: "instant", levels: [{ buildSeconds: 0 }] },
        {
            id: "tower",
            slots: [{}, {}],
            levels: Array.from({ length: 20 }, () => ({ buildSeconds: 100 })),
        },
    ]);
    await changeEntries(packDir, "research.json", (research) => [
        ...research,
        { id: "long", levels: Array.from({ length: 20 }, () => ({ researchSeconds: 90 })) },
    ]);
});

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, START);
});

/** A copy of the test's pack for a test to change, removed when the test ends. */
async function ownPack(): Promise<string> {
    const directory = await copyPack(packDir);
    onTestFinished(() => rm(directory, { force: true, recursive: true }));
    return directory;
}

type ServerOptions = {
    adapter?: FakeNotificationAdapter | null;
    pack?: string;
    connection?: Connection["db"];
};

/** A server on the test's database and clock, with the engine's own triggers. */
function startServer({
    adapter = new FakeNotificationAdapter(),
    pack = packDir,
    connection = connectForTest(databaseUrl),
}: ServerOptions = {}) {
    const loaded = loadPack(pack);
    const services = createServices({
        pack: loaded.content,
        packIdentity: loaded.version,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connection),
        domainEvents: new DomainEventBus(() => {}),
        auth: { ...TEST_AUTH, accountDeletionGraceDays: 0 },
        notificationAdapter: adapter ?? undefined,
    });
    const api = withActionKeys(buildApi(services, TEST_API));
    onTestFinished(() => api.close());

    return {
        api,
        services,
        adapter,
        dispatch: () => services.notificationDispatcher!.dispatch(),
        /** What was sent so far, in order. */
        sent: () => (adapter?.sent ?? []).map(({ message }) => message),
    };
}

type Server = ReturnType<typeof startServer>;

type JobView = { id: string; endsAt: string };
type Queues = Record<
    "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue",
    Array<JobView>
>;

const QUEUES = {
    build: "buildQueue",
    training: "trainingQueue",
    heal: "healQueue",
    research: "researchQueue",
} as const satisfies Record<QueueKind, keyof Queues>;

const post = (server: Server, owner: Player, path: string, payload: object = {}) =>
    server.api.inject({
        method: "POST",
        url: `/bases/${owner.id}${path}`,
        headers: owner.headers,
        payload,
    });

const read = async (server: Server, owner: Player) =>
    (await server.api.inject({ url: `/bases/${owner.id}`, headers: owner.headers })).json<
        Queues & { buildings: Record<string, Array<number>> }
    >();

/** A player with a phone, and a base that can start jobs of every kind, and speed them up. */
async function player(server: Server): Promise<Player> {
    const founded = await foundPlayer(server.api);
    const registered = await server.api.inject({
        method: "PUT",
        url: "/accounts/me/devices/phone",
        headers: founded.headers,
        payload: { platform: "android", token: `token-${founded.id}` },
    });
    expect(registered.statusCode).toBe(200);
    await change(founded, (base) => ({
        ...base,
        units: { "unit-a": 100 },
        wounded: { "unit-a": 50 },
        buildings: { ...base.buildings, storehouse: [1] },
        items: { "speedup-1m": 1000, "speedup-build-1h": 1000, "builder-1h": 1 },
    }));
    return founded;
}

const change = ({ id }: Player, work: (base: Base) => Base) =>
    new PgUnitOfWork(database).run(async ({ bases }) =>
        bases.update(work((await bases.findByIdForUpdate(id))!))
    );

/** Starts a job and returns it as the player sees it. */
async function start(
    server: Server,
    owner: Player,
    kind: QueueKind,
    order: object
): Promise<JobView> {
    const paths = { build: "/builds", training: "/training", heal: "/heal", research: "/research" };
    const answer = await post(server, owner, paths[kind], order);
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json<Queues>()[QUEUES[kind]].at(-1)!;
}

const speedUp = (
    server: Server,
    owner: Player,
    target: { queue: QueueKind; jobId: string },
    { count = 1, itemId = "speedup-1m" } = {}
) => post(server, owner, `/items/${itemId}/use`, { count, target });

/** The pushes that wait to be sent. */
async function waiting() {
    const { rows } = await database.execute<{
        key: string;
        base_id: string;
        due_at: string;
        data: object;
    }>(`
        select source_key as key, base_id, due_at, data from notification_intents
        where status = 'pending' order by source_key
    `);
    return rows.map(({ key, base_id, due_at, data }) => ({
        key,
        baseId: base_id,
        dueAt: new Date(due_at),
        data,
    }));
}

const intentCount = async () =>
    (await database.execute("select 1 from notification_intents")).rows.length;

const ORDERS = [
    {
        kind: "build",
        order: { buildingId: "tower", slot: 1 },
        seconds: 100,
        data: { kind: "build", buildingId: "tower", slot: 1, level: 1 },
    },
    {
        kind: "training",
        order: { unitId: "unit-a", count: 3 },
        seconds: 90,
        data: { kind: "training", unitId: "unit-a", count: 3 },
    },
    {
        kind: "heal",
        order: { unitId: "unit-a", count: 10 },
        seconds: null,
        data: { kind: "heal", unitId: "unit-a", count: 10 },
    },
    {
        kind: "research",
        order: { researchId: "long" },
        seconds: 90,
        data: { kind: "research", researchId: "long", level: 1 },
    },
] as const;

describe.each(ORDERS)("a $kind job", ({ kind, order, seconds, data }) => {
    it("is pushed when it ends, with what it makes and nothing else", async () => {
        const server = startServer();
        const owner = await player(server);
        const startedAt = now;
        const job = await start(server, owner, kind, order);
        const endsAt = new Date(job.endsAt);
        if (seconds !== null) {
            expect(endsAt).toEqual(later(seconds));
        }

        now = new Date(endsAt.getTime() - 1);
        // Reading the base writes nothing, before the end and after it.
        await read(server, owner);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = endsAt;
        await read(server, owner);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const { rows } = await database.execute<{ id: string }>("select id from worlds");
        expect(server.adapter?.sent).toEqual([
            {
                message: {
                    id: expect.any(String),
                    type: "job.done",
                    baseId: owner.id,
                    worldId: rows[0].id,
                    data,
                    createdAt: startedAt,
                },
                targets: [{ deviceId: "phone", platform: "android", token: `token-${owner.id}` }],
            },
        ]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it("moves its push when it is sped up, and is pushed at once when that ends it", async () => {
        const server = startServer();
        const owner = await player(server);
        const job = await start(server, owner, kind, order);
        // Long enough for a speed-up that doesn't end it.
        const endsAt = later(600);
        await database.execute(`update queue_jobs set ends_at = '${endsAt.toISOString()}'`);
        const target = { queue: kind, jobId: job.id };

        expect((await speedUp(server, owner, target)).statusCode).toBe(200);
        expect(await waiting()).toEqual([
            { key: `job:${job.id}`, baseId: owner.id, dueAt: later(540), data },
        ]);

        now = later(10);
        expect((await speedUp(server, owner, target, { count: 9 })).statusCode).toBe(200);
        expect(await waiting()).toEqual([
            { key: `job:${job.id}`, baseId: owner.id, dueAt: now, data },
        ]);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(server.sent()).toMatchObject([{ type: "job.done", data }]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });
});

it("pushes a job that takes no time at once", async () => {
    const server = startServer();
    const owner = await player(server);

    await start(server, owner, "build", { buildingId: "instant" });

    expect(await server.dispatch()).toMatchObject({ sent: 1 });
    expect(server.sent()).toMatchObject([
        { data: { kind: "build", buildingId: "instant", slot: 0, level: 1 } },
    ]);
});

it("changes no push when a job isn't moved", async () => {
    const server = startServer();
    const owner = await player(server);
    await start(server, owner, "build", { buildingId: "tower", slot: 0 });
    const before = (await database.execute("select * from notification_intents")).rows;
    now = later(5);

    await start(server, owner, "training", { unitId: "unit-a", count: 1 });
    expect((await post(server, owner, "/items/builder-1h/use")).statusCode).toBe(200);

    const { rows } = await database.execute("select * from notification_intents order by due_at");
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(before[0]);
});

/** An owner with a build that asks for help, and an ally. */
async function askedForHelp(server: Server) {
    const [owner, helper] = [await player(server), await player(server)];
    await allianceOf(owner, helper);
    const order = { buildingId: "tower", slot: 0 };
    const job = await start(server, owner, "build", order);
    const asked = await owner.post("/build-help", { ...order, targetLevel: 1 });
    expect(asked.statusCode, asked.body).toBe(201);
    return { owner, helper, job, requestId: asked.json<{ id: string }>().id };
}

describe("an ally's help", () => {
    it("moves the push of the build it helps, for the build's owner", async () => {
        const server = startServer();
        const { owner, helper, job, requestId } = await askedForHelp(server);
        const data = { kind: "build", buildingId: "tower", slot: 0, level: 1 };
        expect(await waiting()).toMatchObject([{ dueAt: new Date(job.endsAt) }]);

        expect((await helper.post(`/build-help/${requestId}/help`)).statusCode).toBe(204);

        const dueAt = later(100 - SECONDS_PER_HELP);
        expect(await waiting()).toEqual([{ key: `job:${job.id}`, baseId: owner.id, dueAt, data }]);
        now = dueAt;
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(server.adapter?.sent).toMatchObject([
            { message: { baseId: owner.id, data }, targets: [{ token: `token-${owner.id}` }] },
        ]);
    });

    it("that ends the build pushes it at once", async () => {
        const server = startServer();
        const { helper, requestId } = await askedForHelp(server);
        now = later(80);

        expect((await helper.post(`/build-help/${requestId}/help`)).statusCode).toBe(204);

        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });
});

/** The queries of a build, a speed-up of it and a help with it. */
const queriesOf = async (options: ServerOptions) => {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const server = startServer({ ...options, connection });
    const [owner, helper] = [await player(server), await player(server)];
    await allianceOf(owner, helper);
    const count = async <Result>(work: () => PromiseLike<Result>) => {
        queries.mockClear();
        const result = await work();
        return { result, queries: queries.mock.calls.length };
    };

    const order = { buildingId: "tower", slot: 0 };
    const build = await count(() => start(server, owner, "build", order));
    const asked = await owner.post("/build-help", { ...order, targetLevel: 1 });
    const target = { queue: "build", jobId: build.result.id } as const;
    const speedup = await count(() => speedUp(server, owner, target));
    expect(speedup.result.statusCode).toBe(200);
    const path = `/build-help/${asked.json<{ id: string }>().id}/help`;
    const help = await count(() => helper.post(path));
    expect(help.result.statusCode).toBe(204);

    return { build: build.queries, speedup: speedup.queries, help: help.queries };
};

describe("job.done when it is off", () => {
    it("by the player writes nothing", async () => {
        const server = startServer();
        const owner = await player(server);
        const settings = (disabled: Array<string>) =>
            server.api.inject({
                method: "PUT",
                url: `/bases/${owner.id}/notification-settings`,
                headers: owner.headers,
                payload: { disabled },
            });
        expect((await settings(["job.done"])).statusCode).toBe(200);

        const job = await start(server, owner, "build", { buildingId: "tower", slot: 0 });
        await speedUp(server, owner, { queue: "build", jobId: job.id });

        expect(await intentCount()).toBe(0);
    });

    it("by the pack, or without an adapter, writes nothing and costs no query", async () => {
        const without = await queriesOf({ adapter: null });
        const pack = await ownPack();
        await writeFile(join(pack, "notifications.json"), JSON.stringify({ triggers: {} }));
        expect(await queriesOf({ pack })).toEqual(without);
        expect(await intentCount()).toBe(0);

        // Whose base it is, what its player turned off, whether the account is deleted, the push.
        expect(await queriesOf({})).toEqual({
            build: without.build + 4,
            speedup: without.speedup + 4,
            help: without.help + 4,
        });
        expect(await intentCount()).toBe(1);
        expect(without.build).toBeGreaterThan(0);
    });
});

/** Sends an attack on `target`, and returns when it lands. */
async function attack(server: Server, sender: Player, target: Player): Promise<Date> {
    const sent = await post(server, sender, "/marches", {
        baseId: target.id,
        army: { "unit-a": 3 },
    });
    expect(sent.statusCode, sent.body).toBe(201);
    return new Date(sent.json<{ marches: Array<{ arrivesAt: string }> }>().marches[0].arrivesAt);
}
const jobCount = async () => (await database.execute("select 1 from queue_jobs")).rows.length;

describe("a job that nobody writes about when it ends", () => {
    it.each([
        { when: "before it ends", seconds: 1 },
        { when: "after it ended and before its push", seconds: -1 },
    ])(
        "is pushed once, at its end, when its base is attacked and saved $when",
        async ({ seconds }) => {
            const server = startServer();
            const [owner, attacker] = [await player(server), await player(server)];
            const job = await start(server, owner, "training", { unitId: "unit-a", count: 3 });
            const landsAt = await attack(server, attacker, owner);
            // The job ends that long after the landing.
            const endsAt = new Date(landsAt.getTime() + seconds * 1000).toISOString();
            await database.execute(`update queue_jobs set ends_at = '${endsAt}'`);
            await database.execute(`update notification_intents set due_at = '${endsAt}'`);
            const asked = await waiting();

            // The owner's next change saves the base with the landing, with or without the job.
            now = landsAt;
            expect((await post(server, owner, "/items/builder-1h/use")).statusCode).toBe(200);

            expect(await owner.reports("base.attacked")).toHaveLength(1);
            expect(await jobCount()).toBe(seconds > 0 ? 1 : 0);
            expect(await waiting()).toEqual(asked);
            expect(asked).toMatchObject([{ key: `job:${job.id}`, dueAt: new Date(endsAt) }]);
            now = later(1);
            expect(await server.dispatch()).toMatchObject({ sent: 1 });
            expect(server.sent()).toMatchObject([
                { baseId: owner.id, data: { kind: "training", unitId: "unit-a", count: 3 } },
            ]);
        }
    );

    it("says the level that it brings, whatever else is built meanwhile", async () => {
        const server = startServer();
        const owner = await player(server);
        const build = (slot: number) =>
            start(server, owner, "build", { buildingId: "tower", slot });
        const first = await build(0);
        await build(1);
        const target = { queue: "build", jobId: first.id } as const;
        await speedUp(server, owner, target, { itemId: "speedup-build-1h" });
        const next = await build(0);

        now = new Date(next.endsAt);
        await server.dispatch();

        const levels = server.sent().map(({ data }) => `slot ${data.slot}: level ${data.level}`);
        expect(levels.toSorted()).toEqual([
            "slot 0: level 1",
            "slot 0: level 2",
            "slot 1: level 1",
        ]);
        expect((await read(server, owner)).buildings.tower).toEqual([2, 1]);
    });

    it("is pushed, and ends, when a new pack has retired its building and changed its times", async () => {
        await activatePack(database, loadPack(packDir).version);
        const server = startServer();
        const owner = await player(server);
        const job = await start(server, owner, "build", { buildingId: "tower", slot: 0 });
        const newPack = await ownPack();
        await changeEntries(newPack, "buildings.json", (buildings) =>
            buildings.map((building) =>
                building.id === "tower"
                    ? {
                          ...building,
                          retired: true,
                          levels: Array.from({ length: 20 }, () => ({ buildSeconds: 9999 })),
                      }
                    : building
            )
        );
        await activatePack(database, loadPack(newPack).version, {}, ["buildings.tower"]);
        const updated = startServer({ pack: newPack });

        now = new Date(job.endsAt);
        expect(await updated.dispatch()).toMatchObject({ sent: 1 });

        expect(updated.sent()).toMatchObject([{ data: { buildingId: "tower", level: 1 } }]);
        expect((await read(updated, owner)).buildings.tower).toEqual([1, 0]);
    });

    it("isn't pushed once its account is deleted", async () => {
        const server = startServer();
        const owner = await player(server);
        await start(server, owner, "training", { unitId: "unit-a", count: 5 });
        await server.services.accountDeletions.schedule(owner.accountId);
        now = later(60);
        expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
            deletedAccounts: 1,
        });
        expect(await intentCount()).toBe(0);

        // The job goes on, as its base stays on the map.
        expect(await jobCount()).toBe(1);

        now = later(24 * 3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0, skipped: 0 });
    });
});

/** The same numbers in [0, 1) for the same seed (mulberry32), so a failed run can be repeated. */
function seeded(seed: number) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
}

it("keeps one push for each running job, at its end, whatever is done to it", async () => {
    const seed = Math.floor(Math.random() * 2 ** 32);
    const random = seeded(seed);
    const below = (limit: number) => Math.floor(random() * limit);
    const pick = <Item>(items: ReadonlyArray<Item>): Item => items[below(items.length)];
    const adapter = new FakeNotificationAdapter();
    const servers = [startServer({ adapter }), startServer({ adapter })];
    const players: Array<Player> = [];
    for (let index = 0; index < 4; index += 1) {
        players.push(await player(servers[0]));
    }
    await allianceOf(players[0], ...players.slice(1));
    const done = { started: 0, spedUp: 0, helped: 0 };

    const startAny = async (server: Server, owner: Player) => {
        const [path, order] = pick([
            ["/builds", { buildingId: "tower", slot: below(2) }],
            ["/builds", { buildingId: "instant" }],
            ["/builds", { buildingId: "alpha-producer" }],
            ["/training", { unitId: "unit-a", count: 1 + below(4) }],
            ["/heal", { unitId: "unit-a", count: 1 + below(3) }],
            ["/research", { researchId: pick(["long", "research-a"]) }],
        ] as const);
        const answer = await post(server, owner, path, order);
        expect([201, 409], answer.body).toContain(answer.statusCode);
        done.started += answer.statusCode === 201 ? 1 : 0;
    };
    const speedUpAny = async (server: Server, owner: Player) => {
        const base = await read(server, owner);
        const kinds = ["build", "training", "heal", "research"] as const;
        const jobs = kinds.flatMap((queue) =>
            base[QUEUES[queue]].map(({ id }) => ({ queue, jobId: id }))
        );
        if (jobs.length > 0) {
            // Another request may have ended the job meanwhile.
            const answer = await speedUp(server, owner, pick(jobs));
            expect([200, 400], answer.body).toContain(answer.statusCode);
            done.spedUp += answer.statusCode === 200 ? 1 : 0;
        }
    };
    const askForHelp = async (server: Server, owner: Player) => {
        const { rows } = await database.execute<{ target: string; slot: number; amount: number }>(
            `select target, slot, amount from queue_jobs
            where base_id = '${owner.id}' and kind = 'build'`
        );
        if (rows.length > 0) {
            const { target, slot, amount } = pick(rows);
            const order = { buildingId: target, slot, targetLevel: amount };
            await owner.send("POST", "/build-help", order, server.api);
        }
    };
    const helpAny = async (server: Server, helper: Player) => {
        const listed = await helper.send("GET", "/build-help", undefined, server.api);
        const { requests } = listed.json<{ requests: Array<{ id: string }> }>();
        if (requests.length > 0) {
            const path = `/build-help/${pick(requests).id}/help`;
            const answer = await helper.send("POST", path, undefined, server.api);
            expect([204, 404, 409], answer.body).toContain(answer.statusCode);
            done.helped += answer.statusCode === 204 ? 1 : 0;
        }
    };
    const actions = [startAny, startAny, speedUpAny, askForHelp, helpAny, helpAny];

    /** One push waits for each job that runs, at its end; every other job was pushed once. */
    const check = async () => {
        await servers[0].dispatch();
        const { rows } = await database.execute<{
            id: string;
            base_id: string;
            ends_at: string;
            kind: QueueKind;
            target: string;
            slot: number | null;
            amount: number;
        }>(`select * from queue_jobs where ends_at > '${now.toISOString()}' order by id`);
        const expected = rows.map(({ id, base_id, ends_at, kind, target, slot, amount }) => ({
            key: `job:${id}`,
            baseId: base_id,
            dueAt: new Date(ends_at),
            data: {
                build: { kind, buildingId: target, slot, level: amount },
                training: { kind, unitId: target, count: amount },
                heal: { kind, unitId: target, count: amount },
                research: { kind, researchId: target, level: amount },
            }[kind],
        }));
        const pushes = await waiting();
        expect(
            pushes.toSorted((left, right) => (left.key < right.key ? -1 : 1)),
            `seed ${seed}`
        ).toEqual(expected);
        expect(adapter.sent, `seed ${seed}`).toHaveLength(done.started - rows.length);
        expect(await intentCount(), `seed ${seed}`).toBe(done.started);
    };

    const enough = () => done.started >= 20 && done.spedUp >= 5 && done.helped >= 3;
    for (let round = 0; round < 40 || !enough(); round += 1) {
        await Promise.all([
            ...Array.from({ length: 1 + below(5) }, () =>
                pick(actions)(pick(servers), pick(players))
            ),
            pick(servers).dispatch(),
        ]);
        await check();
        now = later(below(25));
    }
});
