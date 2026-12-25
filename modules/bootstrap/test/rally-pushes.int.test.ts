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
/** Long enough for an ally's march to reach the leader from anywhere on the map. */
const WAIT_SECONDS = 1000;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** With the trigger, rallies, and room for several marches. */
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

const later = (seconds: number) => addSeconds(now, seconds);

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const path = join(packDir, "base.json");
    const settings = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
        path,
        JSON.stringify({
            ...settings,
            // Without the fixture's cooldown for joining alliances.
            allianceCooldownSeconds: undefined,
            rallyWaitSeconds: [WAIT_SECONDS],
            grants: { marches: 6, rallySize: 100 },
        })
    );
    await writeFile(
        join(packDir, "notifications.json"),
        JSON.stringify({ triggers: { "rally.incoming": {} } })
    );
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
    const services = createServices({
        pack: loaded.content,
        packIdentity: loaded.version,
        clock: { now: () => later(aheadSeconds) },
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
        dispatch: () => services.notificationDispatcher!.dispatch(),
        /** What was sent so far, in order. */
        sent: () => adapter?.sent ?? [],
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
        await bases.update({ ...base, units: { "unit-a": 1000 } });
    });
    return founded;
}

const players = (server: Server, count: number) =>
    Promise.all(Array.from({ length: count }, () => player(server)));

/** Carries out a change of `by` on its alliance, which has to work. */
async function must(by: Player, path: string, payload?: object) {
    const answer = await by.post(path, payload);
    expect(answer.statusCode, `${path}: ${answer.body}`).toBeLessThan(300);
}

/** Lets `member` into the alliance of `by`. */
async function admit(member: Player, allianceId: string, by: Player) {
    await must(member, "/request", { allianceId });
    await must(by, "/approve", { baseId: member.id });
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

async function deleteAccount(server: Server, { accountId }: Player) {
    await server.services.accountDeletions.schedule(accountId);
    now = later(60);
    expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
        deletedAccounts: 1,
    });
}

const army = { "unit-a": 1 };

type Rally = { id: string; launchAt: string; arrivesAt: string };
type RallyMarch = Rally & { rallyId?: string };
type IncomingRally = {
    rallyId: string;
    leaderBaseId: string;
    phase: "gathering" | "marching";
    launchAt: string;
    arrivesAt: string;
};

/** Starts a rally, and returns it as its leader sees it. */
async function start(server: Server, leader: Player, target: object): Promise<Rally> {
    const known = new Set((await marchesOf(server, leader)).map(({ id }) => id));
    const answer = await post(server, leader, "/rallies", {
        ...target,
        army,
        waitSeconds: WAIT_SECONDS,
    });
    expect(answer.statusCode, answer.body).toBe(201);
    const { id, launchAt, arrivesAt } = answer
        .json<{ marches: Array<RallyMarch> }>()
        .marches.find((march) => march.rallyId && !known.has(march.id))!;
    return { id, launchAt, arrivesAt };
}

const startOn = (server: Server, leader: Player, target: Player) =>
    start(server, leader, { baseId: target.id });

const marchesOf = async ({ api }: Server, owner: Player) =>
    (await api.inject({ url: `/bases/${owner.id}`, headers: owner.headers })).json<{
        marches: Array<RallyMarch>;
    }>().marches;

/** The rallies on their way that the target's base view shows. */
const incomingOf = async ({ api }: Server, target: Player) =>
    (await api.inject({ url: `/bases/${target.id}`, headers: target.headers })).json<{
        incoming: Array<IncomingRally>;
    }>().incoming;

const joinOf = (server: Server, joiner: Player, { id }: Rally) =>
    post(server, joiner, `/rallies/${id}/join`, { army });

async function joins(server: Server, joiner: Player, rally: Rally) {
    const answer = await joinOf(server, joiner, rally);
    expect(answer.statusCode, answer.body).toBe(201);
}

async function recalls(server: Server, owner: Player, { id }: Rally) {
    const answer = await post(server, owner, `/rallies/${id}/recall`);
    expect(answer.statusCode, answer.body).toBe(200);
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

const pushOf = ({ id, launchAt, arrivesAt }: Rally, leader: Player, target: Player) => ({
    key: `rally:${id}:incoming`,
    baseId: target.id,
    dueAt: new Date(launchAt),
    data: { leaderBaseId: leader.id, arrivesAt },
});

describe("a push of a rally", () => {
    it("goes to its target alone, at the launch, with who leads it and when it arrives", async () => {
        const server = startServer();
        const [leader, joiner, target] = await players(server, 3);
        await allianceOf(leader, joiner);
        const rally = await startOn(server, leader, target);
        await joins(server, joiner, rally);

        now = addMilliseconds(new Date(rally.launchAt), -1);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = new Date(rally.launchAt);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        const { rows } = await database.execute<{ id: string }>("select id from worlds");
        const message = {
            id: expect.any(String),
            type: "rally.incoming",
            baseId: target.id,
            worldId: rows[0].id,
            data: { leaderBaseId: leader.id, arrivesAt: rally.arrivesAt },
            createdAt: START,
        };
        const phone = { deviceId: "phone", platform: "android", token: `token-${target.id}` };
        expect(server.sent()).toEqual([{ message, targets: [phone] }]);
        now = new Date(rally.arrivesAt);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(await target.reports("base.attacked")).toHaveLength(1);
    });

    it("says nothing that the target's base view doesn't, from when it is asked for", async () => {
        const server = startServer();
        const [leader, target] = await players(server, 2);
        await allianceOf(leader);
        const rally = await startOn(server, leader, target);

        const [push] = await waiting();
        const shown = {
            rallyId: rally.id,
            ...push.data,
            launchAt: push.dueAt.toISOString(),
        };
        expect(await incomingOf(server, target)).toMatchObject([{ ...shown, phase: "gathering" }]);
        now = push.dueAt;
        expect(await incomingOf(server, target)).toMatchObject([{ ...shown, phase: "marching" }]);
    });

    it("is due when the rally launches, though another server saved the target later", async () => {
        const [server, ahead] = [startServer(), startServer({ aheadSeconds: APART_SECONDS })];
        const [leader, target] = await players(server, 2);
        await allianceOf(leader);
        await save(ahead, target);

        const rally = await startOn(server, leader, target);

        expect(new Date(rally.launchAt)).toEqual(later(APART_SECONDS + WAIT_SECONDS));
        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
        expect(await incomingOf(server, target)).toMatchObject([{ rallyId: rally.id }]);
    });

    it("isn't written for a rally on a spawn", async () => {
        const server = startServer();
        const [leader, joiner] = await players(server, 2);
        const allianceId = await allianceOf(joiner, leader);
        const rally = await start(server, leader, { spawnId: "spawn-1" });
        await joins(server, joiner, rally);
        await must(leader, "/leave");
        await admit(leader, allianceId, joiner);
        expect(await intentCount()).toBe(0);

        await recalls(server, leader, rally);

        expect(await intentCount()).toBe(0);
    });

    it("isn't written when the target's player turned it off", async () => {
        const server = startServer();
        const [leader, target] = await players(server, 2);
        await allianceOf(leader);
        const settings = await server.api.inject({
            method: "PUT",
            url: `/bases/${target.id}/notification-settings`,
            headers: target.headers,
            payload: { disabled: ["rally.incoming"] },
        });
        expect(settings.statusCode).toBe(200);

        await startOn(server, leader, target);

        expect(await intentCount()).toBe(0);
    });

    it("goes with the target's account, also when the leader comes back later", async () => {
        const server = startServer();
        const [leader, member, target] = await players(server, 3);
        const allianceId = await allianceOf(member, leader);
        await startOn(server, leader, target);
        expect(await intentCount()).toBe(1);

        await deleteAccount(server, target);
        expect(await intentCount()).toBe(0);
        await must(leader, "/leave");
        await admit(leader, allianceId, member);

        expect(await intentCount()).toBe(0);
    });
});

type Scene = {
    server: Server;
    leader: Player;
    /** Leads the alliance, and has joined the rally. */
    member: Player;
    target: Player;
    rally: Rally;
};

/** Every way a rally ends before its launch, and whether the alliance's others go on. */
const ENDS: Array<{
    way: string;
    end: (scene: Scene) => Promise<unknown>;
    othersStay: boolean;
}> = [
    {
        way: "its leader cancels it",
        end: ({ server, leader, rally }) => recalls(server, leader, rally),
        othersStay: true,
    },
    {
        way: "its leader leaves the alliance",
        end: ({ leader }) => must(leader, "/leave"),
        othersStay: true,
    },
    {
        way: "its leader is kicked",
        end: ({ leader, member }) => must(member, "/kick", { baseId: leader.id }),
        othersStay: true,
    },
    {
        way: "its leader's account is deleted",
        end: ({ server, leader }) => deleteAccount(server, leader),
        othersStay: true,
    },
    {
        way: "the alliance disbands",
        end: ({ member }) => must(member, "/disband"),
        othersStay: false,
    },
    {
        way: "everyone leaves the alliance",
        end: async ({ leader, member }) => {
            await must(member, "/leave");
            await must(leader, "/leave");
        },
        othersStay: false,
    },
];

/** A rally that gathers, with `member`, who leads the alliance, in it. */
async function gathering(): Promise<Scene & { allianceId: string }> {
    const server = startServer();
    const [leader, member, target] = await players(server, 3);
    const allianceId = await allianceOf(member, leader);
    const rally = await startOn(server, leader, target);
    await joins(server, member, rally);
    return { server, leader, member, target, rally, allianceId };
}

describe("a push of a rally that hasn't launched", () => {
    it.each(ENDS)("is taken back when $way", async ({ end, othersStay }) => {
        const scene = await gathering();
        const { server, member, target, rally } = scene;
        const stranger = await player(server);
        await allianceOf(stranger);
        const ofMember = pushOf(await startOn(server, member, target), member, target);
        const ofStranger = pushOf(await startOn(server, stranger, target), stranger, target);
        now = later(10);

        await end(scene);

        const kept = othersStay ? [ofMember, ofStranger] : [ofStranger];
        expect(await waiting()).toEqual(kept.toSorted(byKey));
        expect(await intentCount()).toBe(kept.length);
        now = new Date(rally.launchAt);
        const shown = (await incomingOf(server, target)).map(({ rallyId }) => rallyId);
        expect(shown).not.toContain(rally.id);
        expect(shown).toHaveLength(kept.length);
    });

    it("is taken back when its launch is ended, as nobody sets out", async () => {
        const server = startServer();
        const [leader, target] = await players(server, 2);
        await allianceOf(leader);
        const rally = await startOn(server, leader, target);
        const { rows } = await database.execute<{ id: string }>("select id from arrivals");
        now = new Date(rally.launchAt);

        await server.services.arrivals.cancel("operator", rows[0].id);

        expect(await waiting()).toEqual([]);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(await incomingOf(server, target)).toEqual([]);
    });

    it("is what it was when others join it, turn back or leave", async () => {
        const { server, leader, member, target, rally } = await gathering();
        const push = pushOf(rally, leader, target);
        expect(await waiting()).toEqual([push]);
        now = later(10);

        await recalls(server, member, rally);
        await must(member, "/leave");

        expect(await waiting()).toEqual([push]);
    });

    it("is what it was when a server whose clock is behind takes a join", async () => {
        const [server, ahead] = [startServer(), startServer({ aheadSeconds: APART_SECONDS })];
        const [leader, joiner, target] = await players(server, 3);
        await allianceOf(leader, joiner);
        const rally = await startOn(ahead, leader, target);
        await save(ahead, joiner);

        await joins(server, joiner, rally);

        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
    });

    it("is asked for again when its leader is back before the launch", async () => {
        const { server, leader, member, target, rally, allianceId } = await gathering();
        const cancelled = await startOn(server, leader, target);
        await recalls(server, leader, cancelled);
        await must(leader, "/leave");
        expect(await waiting()).toEqual([]);
        now = later(10);

        await admit(leader, allianceId, member);

        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
        now = new Date(rally.launchAt);
        expect(await incomingOf(server, target)).toMatchObject([{ rallyId: rally.id }]);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
    });

    it("isn't asked for again when its leader is back at the launch, or elsewhere", async () => {
        const { server, leader, member, target, rally, allianceId } = await gathering();
        const other = await player(server);
        const otherId = await allianceOf(other);
        await must(leader, "/leave");
        await admit(leader, otherId, other);
        expect(await waiting()).toEqual([]);
        await must(leader, "/leave");
        now = new Date(rally.launchAt);

        await admit(leader, allianceId, member);

        expect(await waiting()).toEqual([]);
        expect(await incomingOf(server, target)).toEqual([]);
    });
});

describe("a push of a rally that has launched", () => {
    it("is taken back by a recall before it is sent", async () => {
        const { server, leader, target, rally } = await gathering();
        now = addSeconds(new Date(rally.launchAt), 1);

        await recalls(server, leader, rally);

        expect(await intentCount()).toBe(0);
        now = new Date(rally.arrivesAt);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(await target.reports("base.attacked")).toEqual([]);
    });

    it("is taken back when its landing is ended before it is sent", async () => {
        const { server, target, rally } = await gathering();
        now = new Date(rally.launchAt);
        // Its request launches the rally.
        expect(await incomingOf(server, target)).toMatchObject([{ rallyId: rally.id }]);
        expect(await intentCount()).toBe(1);
        now = new Date(rally.arrivesAt);

        await server.services.arrivals.cancel("operator", rally.id);

        expect(await intentCount()).toBe(0);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        expect(await target.reports("base.attacked")).toEqual([]);
    });

    it("that was sent is followed by none after a recall", async () => {
        const { server, leader, rally } = await gathering();
        now = addSeconds(new Date(rally.launchAt), 1);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });

        await recalls(server, leader, rally);

        expect(await waiting()).toEqual([]);
        now = new Date(rally.arrivesAt);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it.each(ENDS.slice(1))("stays when $way, as the rally still arrives", async ({ end }) => {
        const scene = await gathering();
        const { server, leader, target, rally } = scene;
        // At the very launch the change comes too late already.
        now = new Date(rally.launchAt);

        await end(scene);

        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        // A deletion takes a minute here, in which a rally may land that has a short way.
        now = new Date(Math.max(now.getTime(), new Date(rally.arrivesAt).getTime()));
        expect(await target.reports("base.attacked")).toHaveLength(1);
    });

    it("stays when the alliance disbands by a clock behind the one its leader left by", async () => {
        const { server, leader, member, target, rally } = await gathering();
        const ahead = startServer({ aheadSeconds: APART_SECONDS });
        now = addSeconds(new Date(rally.launchAt), -1);
        const left = await leader.send("POST", "/leave", undefined, ahead.api);
        expect(left.statusCode, left.body).toBe(200);

        await must(member, "/disband");

        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
        now = new Date(rally.launchAt);
        expect(await incomingOf(server, target)).toMatchObject([{ rallyId: rally.id }]);
    });

    it("stays when its target joins the alliance, as the view still shows it", async () => {
        const { server, leader, member, target, rally, allianceId } = await gathering();
        await admit(target, allianceId, member);
        now = new Date(rally.launchAt);

        expect(await waiting()).toEqual([pushOf(rally, leader, target)]);
        expect(await incomingOf(server, target)).toMatchObject([{ rallyId: rally.id }]);
    });
});

/** The queries of what changes a rally on a base, and of a leave and a join without one. */
const queriesOf = async (options: ServerOptions) => {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const server = startServer({ ...options, connection });
    const [founder, leader, joiner, target] = await players(server, 4);
    const allianceId = await allianceOf(founder, leader, joiner);
    await must(founder, "/leader", { baseId: joiner.id });
    const count = async (act: () => Promise<unknown>) => {
        queries.mockClear();
        await act();
        return queries.mock.calls.length;
    };
    const startOne = async (on: object) => {
        let rally: Rally | undefined;
        // `start` reads the leader's base too, the same with every server.
        const queriesOfStart = await count(async () => {
            rally = await start(server, leader, on);
        });
        return { rally: rally!, queriesOfStart };
    };
    const comeBack = async () => {
        await must(leader, "/request", { allianceId });
        return count(() => must(joiner, "/approve", { baseId: leader.id }));
    };

    const leaveWithout = await count(() => must(leader, "/leave"));
    const comeBackWithout = await comeBack();
    const spawn = await startOne({ spawnId: "spawn-1" });
    const spawnCancel = await count(() => recalls(server, leader, spawn.rally));
    const cancelled = await startOne({ baseId: target.id });
    const cancelIt = await count(() => recalls(server, leader, cancelled.rally));
    const { rally, queriesOfStart } = await startOne({ baseId: target.id });
    const joinIt = await count(() => joins(server, joiner, rally));
    const turnBack = await count(() => recalls(server, joiner, rally));
    const leave = await count(() => must(leader, "/leave"));
    const comeBackLeading = await comeBack();
    now = addSeconds(new Date(rally.launchAt), 1);
    const recallIt = await count(() => recalls(server, leader, rally));

    return {
        start: queriesOfStart,
        join: joinIt,
        turnBack,
        cancel: cancelIt,
        recall: recallIt,
        leave,
        comeBack: comeBackLeading,
        leaveWithout,
        comeBackWithout,
        spawnStart: spawn.queriesOfStart,
        spawnCancel,
    };
};

it("costs no query when it is off by the pack, or without an adapter", async () => {
    const without = await queriesOf({ adapter: null });
    now = START;
    const pack = await copyPack(packDir);
    onTestFinished(() => rm(pack, { force: true, recursive: true }));
    await writeFile(join(pack, "notifications.json"), JSON.stringify({ triggers: {} }));
    expect(await queriesOf({ pack })).toEqual(without);
    now = START;

    expect(await queriesOf({})).toEqual({
        ...without,
        // Who gets the push, and whether they turned it off; the push.
        start: without.start + 2,
        // The push ended, and its row deleted as none was sent.
        cancel: without.cancel + 2,
        recall: without.recall + 2,
        // The alliance's rallies and who joined them, and what a cancel or a start takes.
        leave: without.leave + 4,
        comeBack: without.comeBack + 4,
        // Whether the alliance has a rally on its way.
        leaveWithout: without.leaveWithout + 1,
        comeBackWithout: without.comeBackWithout + 1,
    });
});

const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : 1);

/** The rallies that nobody called off, and that launched, or would as the alliance is now. */
async function stillGoing(): Promise<Set<string>> {
    const { rows } = await database.execute<{ id: string }>(`
        select id from rallies where recalled_at is null and coalesce(launched, exists (
            select from alliance_memberships stint
            where stint.base_id = leader_base_id and stint.alliance_id = rallies.alliance_id
                and joined_at < launch_at and (left_at is null or left_at >= launch_at)
        ))
    `);
    return new Set(rows.map(({ id }) => id));
}

it("keeps exactly the pushes of the rallies still coming, whatever is done", async () => {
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
    const [host, ...members] = await players(server, 4);
    const targets = await players(server, 2);
    const allianceId = await allianceOf(host, ...members);
    const open = await host.send("PATCH", "/join-settings", { joinPolicy: "open" });
    expect(open.statusCode, open.body).toBe(200);

    const rallies: Array<{ rally: Rally; leader: Player; target: Player }> = [];
    /** Every rally so far, also those that have landed, whose marches may still walk home. */
    const known = new Set<string>();
    const pushed = new Set<string>();
    const done = {
        started: 0,
        joined: 0,
        cancelled: 0,
        recalled: 0,
        turnedBack: 0,
        left: 0,
        cameBack: 0,
    };
    const accepted = (answer: { statusCode: number; body: string }) => {
        expect([200, 201, 204, 400, 409], `seed ${seed}: ${answer.body}`).toContain(
            answer.statusCode
        );
        return answer.statusCode < 300;
    };

    const startAny = async (leader: Player) => {
        const target = pick(targets);
        const on = pick(servers);
        const answer = await post(on, leader, "/rallies", {
            baseId: target.id,
            army,
            waitSeconds: WAIT_SECONDS,
        });
        if (accepted(answer)) {
            const { id, launchAt, arrivesAt } = answer
                .json<{ marches: Array<RallyMarch> }>()
                .marches.find((march) => march.rallyId === march.id && !known.has(march.id))!;
            known.add(id);
            rallies.push({ rally: { id, launchAt, arrivesAt }, leader, target });
            done.started += 1;
        }
    };
    const joinAny = async (joiner: Player) => {
        const others = rallies.filter(({ leader }) => leader !== joiner).slice(-4);
        if (others.length > 0) {
            const answer = await joinOf(pick(servers), joiner, pick(others).rally);
            done.joined += accepted(answer) ? 1 : 0;
        }
    };
    /** Recalls a rally of its own, one that has launched first, or turns back from another's. */
    const recallAny = async (owner: Player) => {
        const marching = rallies.filter(
            ({ rally, leader }) => leader === owner && new Date(rally.launchAt) <= now
        );
        const choice = marching.length > 0 ? marching : rallies;
        if (choice.length === 0) {
            return;
        }
        const { rally, leader } = pick(choice);
        const launched = new Date(rally.launchAt) <= now;
        if (accepted(await post(pick(servers), owner, `/rallies/${rally.id}/recall`))) {
            done[leader !== owner ? "turnedBack" : launched ? "recalled" : "cancelled"] += 1;
        }
    };
    /** Leaves the alliance, or comes back into it. */
    const moveAny = async (member: Player) => {
        const on = pick(servers).api;
        if (accepted(await member.send("POST", "/leave", undefined, on))) {
            done.left += 1;
        } else if (accepted(await member.send("POST", "/join", { allianceId }, on))) {
            done.cameBack += 1;
        }
    };

    /**
     * The pushes of the rallies that still come. Its target's view shows each that has launched; a
     * view at a later time would launch the others too early.
     */
    const coming = async () => {
        for (const target of targets) {
            const shown = await incomingOf(server, target);
            const going = await stillGoing();
            const marching = rallies
                .filter(({ rally }) => new Date(rally.launchAt) <= now && going.has(rally.id))
                .filter((entry) => entry.target === target);
            expect(
                shown.filter(({ phase }) => phase === "marching").map(({ rallyId }) => rallyId),
                `seed ${seed}`
            ).toEqual(expect.arrayContaining(marching.map(({ rally }) => rally.id)));
        }
        const going = await stillGoing();
        return rallies
            .filter(({ rally }) => going.has(rally.id))
            .map(({ rally, leader, target }) => pushOf(rally, leader, target));
    };
    const check = async () => {
        const left = (await coming()).filter(({ key }) => !pushed.has(key));
        expect((await waiting()).toSorted(byKey), `seed ${seed}`).toEqual(left.toSorted(byKey));
    };
    const dispatch = async () => {
        const due = (await waiting()).filter(({ dueAt }) => dueAt <= now);
        await server.dispatch();
        due.forEach(({ key }) => pushed.add(key));
        expect(adapter.sent, `seed ${seed}`).toHaveLength(pushed.size);
    };
    /**
     * Goes on by up to `seconds`: only to just after the next launch, so that something happens
     * while its rally marches, and past a landing only once every push due was sent.
     */
    const goOn = async (seconds: number) => {
        const isAhead = (at: Date) => at > now;
        const launches = rallies.map(({ rally }) => new Date(rally.launchAt)).filter(isAhead);
        // Sooner than any march gets from one base to another.
        const stop = Math.min(...launches.map(Number)) + below(10) * 1000;
        const next = new Date(Math.min(later(seconds).getTime(), stop));
        const landings = rallies
            .map(({ rally }) => addSeconds(new Date(rally.arrivesAt), -APART_SECONDS))
            .filter((at) => at <= next);
        if (landings.length > 0) {
            await dispatch();
        }
        now = next;
        for (let at = rallies.length - 1; at >= 0; at -= 1) {
            if (new Date(rallies[at].rally.arrivesAt) <= later(APART_SECONDS)) {
                rallies.splice(at, 1);
            }
        }
        if (below(2) === 0) {
            await dispatch();
        }
        await check();
    };

    const enough = () => Object.values(done).every((times) => times >= 2);
    for (let round = 0; round < 30 || !enough(); round += 1) {
        expect(round, `seed ${seed}: ${JSON.stringify(done)}`).toBeLessThan(200);
        // Side by side, but one of each player.
        await Promise.all(
            members.map((member) =>
                pick([startAny, startAny, joinAny, joinAny, recallAny, recallAny, moveAny])(member)
            )
        );
        await check();
        if (below(2) === 0) {
            await goOn(below(300));
        }
    }
}, 180_000);
