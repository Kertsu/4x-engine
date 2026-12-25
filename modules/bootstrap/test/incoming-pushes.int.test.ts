import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus } from "@4x-engine/application";
import { addMilliseconds, addSeconds } from "@4x-engine/core";
import {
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
/** How far the clock of a server that is ahead is before the test's. */
const APART_SECONDS = 5;
/** For a march and a scout alike: long enough to delete an account on the way. */
const SECONDS_PER_TILE = 100;
/** Long enough for an ally's march to reach the leader from anywhere on the map. */
const RALLY_WAIT_SECONDS = 100_000;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** With both triggers, and room for several marches and scouts. */
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

const later = (seconds: number) => addSeconds(now, seconds);

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const edit = async (file: string, changes: object) => {
        const path = join(packDir, file);
        const settings = JSON.parse(await readFile(path, "utf8"));
        await writeFile(path, JSON.stringify({ ...settings, ...changes }));
    };
    await edit("base.json", {
        // Without the fixture's cooldown for joining alliances.
        allianceCooldownSeconds: undefined,
        rallyWaitSeconds: [RALLY_WAIT_SECONDS],
        scoutSpeed: 3600 / SECONDS_PER_TILE,
        grants: { marches: 4, rallySize: 100, scouts: 3 },
    });
    await edit("map.json", { secondsPerTile: SECONDS_PER_TILE });
    await writeFile(
        join(packDir, "notifications.json"),
        JSON.stringify({ triggers: { "attack.incoming": {}, "scout.incoming": {} } })
    );
});

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    known = new Set();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, START);
});

type ServerOptions = {
    adapter?: FakeNotificationAdapter | null;
    pack?: string;
    connection?: Connection["db"];
    aheadSeconds?: number;
};

/** A server on the test's database, with the engine's own triggers. */
function startServer({
    adapter = new FakeNotificationAdapter(),
    pack = packDir,
    connection = connectForTest(databaseUrl),
    aheadSeconds = 0,
}: ServerOptions = {}) {
    const loaded = loadPack(pack);
    const clock = { now: () => later(aheadSeconds) };
    const services = createServices({
        pack: loaded.content,
        packIdentity: loaded.version,
        clock,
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
        clock,
        services,
        adapter,
        dispatch: () => services.notificationDispatcher!.dispatch(),
        /** What was sent so far, in order. */
        sent: () => (adapter?.sent ?? []).map(({ message }) => message),
    };
}

type Server = ReturnType<typeof startServer>;

const post = (server: Server, owner: Player, path: string, payload: object = {}) =>
    server.api.inject({
        method: "POST",
        url: `/bases/${owner.id}${path}`,
        headers: owner.headers,
        payload,
    });

const read = async <Answer>(server: Server, owner: Player, path = ""): Promise<Answer> =>
    (
        await server.api.inject({ url: `/bases/${owner.id}${path}`, headers: owner.headers })
    ).json<Answer>();

/** A player with a phone, and a base with units. */
async function player(server: Server): Promise<Player> {
    const founded = await foundPlayer(server.api);
    const registered = await server.api.inject({
        method: "PUT",
        url: "/accounts/me/devices/phone",
        headers: founded.headers,
        payload: { platform: "android", token: `token-${founded.id}` },
    });
    expect(registered.statusCode).toBe(200);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(founded.id))!;
        await bases.update({ ...base, units: { "unit-a": 100 } });
    });
    return founded;
}

/** Saves the player's base at the server's time. */
async function save(server: Server, owner: Player) {
    const saved = await server.api.inject({
        method: "PUT",
        url: `/bases/${owner.id}/formations/0`,
        headers: owner.headers,
        payload: { army: {}, defends: false },
    });
    expect(saved.statusCode, saved.body).toBe(200);
}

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

async function deleteAccount(server: Server, { accountId }: Player) {
    await server.services.accountDeletions.schedule(accountId);
    now = later(60);
    expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
        deletedAccounts: 1,
    });
}

type Trip = { id: string; startedAt: string; arrivesAt: string };
type Incoming = { incoming: Array<{ marchId: string; attackerBaseId: string; arrivesAt: string }> };

const army = { "unit-a": 3 };

/** What sets out for a base alone, how its player sends it, and what its target hears of it. */
const KINDS = [
    {
        name: "attack",
        trigger: "attack.incoming",
        path: "/marches",
        order: (baseId: string) => ({ baseId, army }),
        trips: async (server: Server, sender: Player) =>
            (await read<{ marches: Array<Trip> }>(server, sender)).marches,
        keyOf: (id: string) => `march:${id}:incoming`,
        dueAt: (_trip: Trip, sentAt: Date) => sentAt,
        data: (sender: Player, { arrivesAt }: Trip) => ({ attackerBaseId: sender.id, arrivesAt }),
        report: "base.attacked",
    },
];

type Kind = (typeof KINDS)[number];

/** How its player sends a scout. Its target hears of it only when it lands. */
const SCOUT = {
    path: "/scouts",
    order: (baseId: string) => ({ baseId }),
    trips: async (server: Server, sender: Player) =>
        (await read<{ scouts: Array<Trip> }>(server, sender, "/scouts")).scouts,
};

type Sent = Pick<Kind, "path" | "order" | "trips">;

/** The trips that `newTrip` has returned: those of one moment are listed in any order. */
let known: Set<string>;

/** The trip of `sender` that is new since the last call. */
async function newTrip(server: Server, { trips }: Pick<Sent, "trips">, sender: Player) {
    const trip = (await trips(server, sender)).find(({ id }) => !known.has(id))!;
    known.add(trip.id);
    return trip;
}

/** Sends one, and returns it as its player sees it. */
async function send(server: Server, kind: Sent, sender: Player, target: Player): Promise<Trip> {
    const answer = await post(server, sender, kind.path, kind.order(target.id));
    expect(answer.statusCode, answer.body).toBe(201);
    return newTrip(server, kind, sender);
}

const recall = (server: Server, { path }: Pick<Sent, "path">, sender: Player, { id }: Trip) =>
    post(server, sender, `${path}/${id}/recall`);

const pushOf = (kind: Kind, sender: Player, target: Player, trip: Trip, sentAt: Date) => ({
    key: kind.keyOf(trip.id),
    baseId: target.id,
    dueAt: kind.dueAt(trip, sentAt),
    data: kind.data(sender, trip),
});

describe.each(KINDS)("a push of an $name", (kind) => {
    it("goes to the target alone, when it is due, with who comes and when", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        const sentAt = now;
        const trip = await send(server, kind, sender, target);
        const dueAt = kind.dueAt(trip, sentAt);

        now = addMilliseconds(dueAt, -1);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = dueAt;
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const { rows } = await database.execute<{ id: string }>("select id from worlds");
        const message = {
            id: expect.any(String),
            type: kind.trigger,
            baseId: target.id,
            worldId: rows[0].id,
            data: kind.data(sender, trip),
            createdAt: sentAt,
        };
        const phone = { deviceId: "phone", platform: "android", token: `token-${target.id}` };
        expect(server.adapter?.sent).toEqual([{ message, targets: [phone] }]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it("is taken back by a recall before it is sent", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        const [kept, recalled] = [
            await send(server, kind, sender, target),
            await send(server, kind, sender, target),
        ];
        const sentAt = now;
        now = later(10);

        const answer = await recall(server, kind, sender, recalled);

        expect(answer.statusCode, answer.body).toBe(200);
        expect(await waiting()).toEqual([pushOf(kind, sender, target, kept, sentAt)]);
        expect(await intentCount()).toBe(1);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(await target.reports(kind.report)).toHaveLength(1);
    });

    it("counts from now, though another server saved the target later", async () => {
        const [server, ahead] = [startServer(), startServer({ aheadSeconds: APART_SECONDS })];
        const [sender, target] = [await player(server), await player(server)];
        await save(ahead, target);

        const trip = await send(server, kind, sender, target);

        expect(new Date(trip.startedAt)).toEqual(later(APART_SECONDS));
        expect(await waiting()).toEqual([pushOf(kind, sender, target, trip, now)]);
        // Before the server's clock has come to where the trip starts.
        now = later(1);
        const answer = await recall(server, kind, sender, trip);
        expect(answer.statusCode, answer.body).toBe(200);
        expect(await intentCount()).toBe(0);
        now = later(3600);
        expect(await target.reports(kind.report)).toEqual([]);
    });

    it("goes out all the same when the sender's account is deleted, as it still arrives", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        const sentAt = now;
        const trip = await send(server, kind, sender, target);

        await deleteAccount(server, sender);

        expect(new Date(trip.arrivesAt) > now).toBe(true);
        expect(await waiting()).toEqual([pushOf(kind, sender, target, trip, sentAt)]);
        now = new Date(trip.arrivesAt);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(await target.reports(kind.report)).toHaveLength(1);
    });

    it("goes with the target's account, and none is written for the base it leaves", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        await send(server, kind, sender, target);
        expect(await intentCount()).toBe(1);

        await deleteAccount(server, target);
        expect(await intentCount()).toBe(0);
        await send(server, kind, sender, target);

        expect(await intentCount()).toBe(0);
    });

    it("isn't written when both happen at once: an account's deletion and a send", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        await server.services.accountDeletions.schedule(target.accountId);
        now = later(60);

        const [answers] = await Promise.all([
            Promise.all(
                [0, 1, 2].map(() => post(server, sender, kind.path, kind.order(target.id)))
            ),
            server.services.accountDeletions.deleteDue(),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
        expect(await intentCount()).toBe(0);
    });

    it("isn't written when the target's player turned it off", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        const settings = await server.api.inject({
            method: "PUT",
            url: `/bases/${target.id}/notification-settings`,
            headers: target.headers,
            payload: { disabled: [kind.trigger] },
        });
        expect(settings.statusCode).toBe(200);

        await send(server, kind, sender, target);

        expect(await intentCount()).toBe(0);
    });
});

describe("an attack", () => {
    it("is in its target's base view with all that the push says, when that goes", async () => {
        const [server, ahead] = [startServer(), startServer({ aheadSeconds: APART_SECONDS })];
        const [sender, target] = [await player(server), await player(server)];
        await save(ahead, target);
        const trip = await send(server, KINDS[0], sender, target);

        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const [{ baseId, data }] = server.sent();
        expect(baseId).toBe(target.id);
        const { incoming } = await read<Incoming>(server, target);
        expect(incoming).toEqual([{ marchId: trip.id, ...data }]);
    });

    it("that is recalled after its push was sent is pushed no more", async () => {
        const server = startServer();
        const [sender, target] = [await player(server), await player(server)];
        const trip = await send(server, KINDS[0], sender, target);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        now = later(10);

        expect((await recall(server, KINDS[0], sender, trip)).statusCode).toBe(200);

        expect(await waiting()).toEqual([]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it("of a rally asks for no push, nor does a march to a spawn or a node", async () => {
        const server = startServer();
        const [leader, joiner, target] = [
            await player(server),
            await player(server),
            await player(server),
        ];
        await allianceOf(leader, joiner);

        const rally = await post(server, leader, "/rallies", {
            baseId: target.id,
            army,
            waitSeconds: RALLY_WAIT_SECONDS,
        });
        expect(rally.statusCode, rally.body).toBe(201);
        const { id } = await newTrip(server, KINDS[0], leader);
        const answers = [
            await post(server, joiner, `/rallies/${id}/join`, { army }),
            await post(server, joiner, "/marches", { spawnId: "spawn-1", army }),
            await post(server, joiner, "/marches", { nodeId: "node-1", army }),
        ];

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
        expect(await intentCount()).toBe(0);
    });
});

/** A scout on its way, with its server and both players. */
async function scouting(server = startServer()) {
    const [sender, target] = [await player(server), await player(server)];
    const trip = await send(server, SCOUT, sender, target);
    return { server, sender, target, trip };
}

/** Lands the scout as a server's worker does. */
const land = async ({ services }: Server) =>
    expect(await services.arrivals.processDue()).toMatchObject({ applied: 1, failures: [] });

const landingPush = ({ sender, target, trip }: Awaited<ReturnType<typeof scouting>>) => ({
    key: `scout:${trip.id}:incoming`,
    baseId: target.id,
    dueAt: now,
    data: { senderBaseId: sender.id, arrivesAt: trip.arrivesAt },
});

describe("a push of a scout", () => {
    it("goes to the target alone, once it can read the report", async () => {
        const trip = await scouting();
        const { server, sender, target } = trip;
        now = addMilliseconds(new Date(trip.trip.arrivesAt), -1);
        await save(server, target);
        await save(server, sender);
        expect(await intentCount()).toBe(0);
        // The landing is processed late.
        now = later(30);

        await land(server);

        expect(await waiting()).toEqual([landingPush(trip)]);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        const [{ type, baseId, data }] = server.sent();
        expect([type, baseId]).toEqual(["scout.incoming", target.id]);
        expect(await target.reports("base.scouted")).toMatchObject([
            { at: data.arrivesAt, payload: { senderBaseId: data.senderBaseId } },
        ]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it("doesn't tell its target when it set out, which the report doesn't either", async () => {
        const { server, target, trip } = await scouting();
        now = new Date(trip.arrivesAt);
        await land(server);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const times = JSON.stringify(server.sent()).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g);
        expect(JSON.stringify(await target.reports("base.scouted"))).not.toContain(trip.startedAt);
        expect(times).not.toBeNull();
        expect(times?.filter((time) => time < trip.arrivesAt)).toEqual([]);
    });

    it("goes out when a request lands the scout, and for one that finds an ally", async () => {
        const { sender, target, trip } = await scouting();
        now = later(1);
        await allianceOf(sender, target);
        now = new Date(trip.arrivesAt);

        expect(await sender.reports("scout.blocked")).toHaveLength(1);

        expect(await waiting()).toHaveLength(1);
        expect(await target.reports("base.scouted")).toHaveLength(1);
    });

    it.each(["recalled", "ended safely"])("isn't asked for when it was %s", async (how) => {
        const { server, sender, target, trip } = await scouting();
        now = how === "recalled" ? later(10) : new Date(trip.arrivesAt);

        if (how === "recalled") {
            expect((await recall(server, SCOUT, sender, trip)).statusCode).toBe(200);
        } else {
            await server.services.arrivals.cancel("operator", trip.id);
        }

        now = later(3600);
        expect(await target.reports("base.scouted")).toEqual([]);
        expect(await intentCount()).toBe(0);
    });

    it.each(["sender", "target"] as const)(
        "depends on the target's account, not the sender's (the %s's is deleted)",
        async (side) => {
            const players = await scouting();
            await deleteAccount(players.server, players[side]);
            now = new Date(players.trip.arrivesAt);

            await land(players.server);

            expect(await waiting()).toEqual(side === "sender" ? [landingPush(players)] : []);
        }
    );
});

/** The queries of sending and recalling an attack and a scout, landing one, and a spawn's march. */
const queriesOf = async (options: ServerOptions) => {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const server = startServer({ ...options, connection });
    const [sender, target] = [await player(server), await player(server)];
    const count = async (path: string, order: object, status: number) => {
        queries.mockClear();
        const answer = await post(server, sender, path, order);
        expect(answer.statusCode, answer.body).toBe(status);
        return queries.mock.calls.length;
    };
    const both = async ({ path, order, trips }: Sent) => {
        const sends = await count(path, order(target.id), 201);
        const { id } = await newTrip(server, { trips }, sender);
        return { send: sends, recall: await count(`${path}/${id}/recall`, {}, 200) };
    };
    const landing = async () => {
        now = new Date((await send(server, SCOUT, sender, target)).arrivesAt);
        queries.mockClear();
        expect(await server.services.arrivals.processDue()).toMatchObject({ applied: 1 });
        return queries.mock.calls.length;
    };

    return {
        attack: await both(KINDS[0]),
        scout: await both(SCOUT),
        spawn: await both({ ...KINDS[0], order: () => ({ spawnId: "spawn-1", army }) }),
        landing: await landing(),
    };
};

/**
 * With a push. A send: who gets it, and whether they turned it off; the push. A recall: the push
 * ended, and its row deleted as none was sent.
 */
const more = ({ send: sends, recall: recalls }: { send: number; recall: number }) => ({
    send: sends + 2,
    recall: recalls + 2,
});

it("costs no query when it is off by the pack, or without an adapter", async () => {
    const without = await queriesOf({ adapter: null });
    const pack = await copyPack(packDir);
    onTestFinished(() => rm(pack, { force: true, recursive: true }));
    await writeFile(join(pack, "notifications.json"), JSON.stringify({ triggers: {} }));
    expect(await queriesOf({ pack })).toEqual(without);

    expect(await queriesOf({})).toEqual({
        attack: more(without.attack),
        scout: without.scout,
        spawn: without.spawn,
        // As for an attack's send.
        landing: without.landing + 2,
    });
});

const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : 1);

it("keeps exactly the pushes of what is on its way, whatever is sent and recalled", async () => {
    const seed = Date.now() % 1_000_000;
    let state = seed;
    // A small generator (mulberry32), so that a failure's seed runs it again.
    const below = (limit: number) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
    };
    const pick = <Item>(items: ReadonlyArray<Item>) => items[below(items.length)];

    const adapter = new FakeNotificationAdapter();
    const server = startServer({ adapter });
    const servers = [server, startServer({ adapter, aheadSeconds: APART_SECONDS })];
    const players: Array<Player> = [];
    for (let index = 0; index < 4; index += 1) {
        players.push(await player(server));
    }
    const done = { sent: 0, recalled: 0, recalledLate: 0 };
    /** What each push not taken back says and when it is due, by its key. */
    const expected = new Map<string, ReturnType<typeof pushOf>>();
    const pushed = new Set<string>();
    const trips: Array<{ kind: Kind; sender: Player; trip: Trip }> = [];

    const sendAny = async (sender: Player) => {
        const on = pick(servers);
        const kind = pick(KINDS);
        const target = pick(players.filter((other) => other !== sender));
        const answer = await post(on, sender, kind.path, kind.order(target.id));
        expect([201, 409], answer.body).toContain(answer.statusCode);
        if (answer.statusCode === 201) {
            const trip = await newTrip(on, kind, sender);
            expected.set(kind.keyOf(trip.id), pushOf(kind, sender, target, trip, on.clock.now()));
            trips.push({ kind, sender, trip });
            done.sent += 1;
        }
    };
    const recallAny = async (sender: Player) => {
        const own = trips.filter((trip) => trip.sender === sender);
        if (own.length === 0) {
            return;
        }
        const { kind, trip } = pick(own.slice(-6));
        const answer = await recall(pick(servers), kind, sender, trip);
        expect([200, 409], answer.body).toContain(answer.statusCode);
        if (answer.statusCode === 200) {
            const key = kind.keyOf(trip.id);
            done.recalled += 1;
            done.recalledLate += pushed.has(key) ? 1 : 0;
            expected.delete(key);
        }
    };

    const check = async () => {
        const left = [...expected.values()].filter(({ key }) => !pushed.has(key));
        expect((await waiting()).toSorted(byKey), `seed ${seed}`).toEqual(left.toSorted(byKey));
    };
    const dispatch = async () => {
        await server.dispatch();
        for (const { key, dueAt } of expected.values()) {
            if (dueAt <= now) {
                pushed.add(key);
            }
        }
    };

    const enough = () => done.sent >= 30 && done.recalled >= 10 && done.recalledLate >= 2;
    for (let round = 0; round < 40 || !enough(); round += 1) {
        // Side by side, but one of each player: so it is clear which trip an answer is about.
        await Promise.all(players.map((sender) => pick([sendAny, sendAny, recallAny])(sender)));
        await check();
        if (below(2) === 0) {
            await dispatch();
            await check();
            expect(adapter.sent, `seed ${seed}`).toHaveLength(pushed.size);
        }
        now = later(below(120));
    }

    // Nothing waits any more, and nothing was pushed twice.
    now = later(24 * 3600);
    await dispatch();
    expect(await waiting()).toEqual([]);
    expect(adapter.sent, `seed ${seed}`).toHaveLength(pushed.size);
});

it("pushes a scout exactly when its target has the report, on servers with clocks apart", async () => {
    const adapter = new FakeNotificationAdapter();
    const servers = [
        startServer({ adapter }),
        startServer({ adapter, aheadSeconds: APART_SECONDS }),
    ];
    const players = [await player(servers[0]), await player(servers[0]), await player(servers[0])];
    const recalled = new Set<string>();
    for (let round = 0; round < 24; round += 1) {
        const [on, other] = round % 2 === 0 ? servers : servers.toReversed();
        const sender = players[round % 3];
        const trip = await send(on, SCOUT, sender, players[(round + 1 + (round % 2)) % 3]);
        if (round % 4 === 3) {
            expect((await recall(other, SCOUT, sender, trip)).statusCode).toBe(200);
            recalled.add(`scout:${trip.id}:incoming`);
        }
        // Around the landing by both clocks, with both workers and dispatchers at once.
        now = addSeconds(new Date(trip.arrivesAt), (round % 9) - 6);
        await Promise.all(servers.map(({ services }) => services.arrivals.processDue()));
        await Promise.all(servers.map(({ dispatch }) => dispatch()));
        now = later(3600);
    }
    await servers[0].services.arrivals.processDue();
    await servers[0].dispatch();

    const reports = await Promise.all(players.map((target) => target.reports("base.scouted")));
    const told = reports
        .flat()
        .map(({ at, payload }) => JSON.stringify([payload.senderBaseId, at]));
    const pushes = adapter.sent.map(({ message: { data } }) =>
        JSON.stringify([data.senderBaseId, data.arrivesAt])
    );
    expect(told).toHaveLength(24 - recalled.size);
    expect(pushes.toSorted()).toEqual(told.toSorted());
});
