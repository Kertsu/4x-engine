import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    allianceTopic,
    baseTopic,
    LiveService,
    LiveTickets,
    membershipTopic,
    type AllianceMemberView,
    type LiveAllianceView,
    type LiveHello,
    type RallyView,
} from "@4x-engine/application";
import type { LiveEnvelope } from "@4x-engine/core";
import {
    LIVE_CHANNEL,
    LIVE_RELAY_APPLICATION_NAME,
    PgLiveRelay,
    PgUnitOfWork,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, type RawData } from "ws";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { delayLiveMessages } from "./late-live-messages.js";
import { expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const WAIT_SECONDS = 300;
/** Longer than any test, so that no pings are sent. */
const NO_PINGS_MS = 600_000;
/** Longer than the wait between two announcements of one alliance. */
const PAST_ANNOUNCEMENT_WAIT_MS = 61_000;
/** Postgres takes no more in one query. */
const MAX_QUERY_VALUES = 65_535;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: ReturnType<typeof connectForTest>;
/** How far the servers' clock is ahead of the real one. */
let aheadMs = 0;

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await copyFixturePack();
    const basePath = join(contentPackDir, "base.json");
    const settings = JSON.parse(await readFile(basePath, "utf8"));
    await writeFile(
        basePath,
        JSON.stringify({
            ...settings,
            rallyWaitSeconds: [WAIT_SECONDS],
            grants: { ...settings.grants, marches: 2, rallySize: 6, transferIntake: 500 },
        })
    );
}, 120_000);

afterAll(async () => {
    if (contentPackDir) {
        await rm(contentPackDir, { recursive: true, force: true });
    }
    await postgres?.stop();
});

beforeEach(async () => {
    delayLiveMessages();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    aheadMs = 0;
});

type Server = { app: FastifyInstance; url: string };

/**
 * A listening server on the test's database: with live updates, unless `live` is false, and with
 * the rest of `config`.
 */
async function startServer({
    live = true,
    ...rest
}: { live?: boolean } & Partial<AppConfig> = {}): Promise<Server> {
    const config: AppConfig = {
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => new Date(Date.now() + aheadMs) },
        ...rest,
        live: live ? { pingIntervalMs: NO_PINGS_MS, relayRetryMs: 20 } : undefined,
    };
    const app = await createApp(config);
    onTestFinished(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;

    return { app, url: `ws://127.0.0.1:${port}` };
}

/** Another server's relay on the test's database, for publishing as a listener would. */
async function startRelay(): Promise<PgLiveRelay> {
    const relay = new PgLiveRelay(databaseUrl, { timeoutMs: 10_000, onProblem: () => {} });
    onTestFinished(() => relay.close());
    await relay.start();

    return relay;
}

/**
 * Takes `table` in access exclusive mode on a connection of the test's own, which blocks every
 * read of it. Returns the release; the test releases it too, when it ends.
 */
async function lockTable(table: string): Promise<() => Promise<void>> {
    const holder = await database.$client.connect();
    await holder.query("begin");
    await holder.query(`lock table ${table} in access exclusive mode`);
    let released = false;
    const release = async () => {
        if (!released) {
            released = true;
            await holder.query("commit");
            holder.release();
        }
    };
    onTestFinished(release);

    return release;
}

/** Waits until `count` sessions of other servers wait for a lock. */
const expectLockWaiters = (count: number) =>
    expectSessions(database, `wait_event_type = 'Lock'`, count);

type Player = { accessToken: string; headers: { authorization: string }; baseId: string };

type Session = Pick<Player, "accessToken" | "headers">;

/** A session of the subject's account, each time a new one. The server takes the fake provider. */
async function signIn(app: FastifyInstance, subject: string): Promise<Session> {
    const answer = await app.inject({
        method: "POST",
        url: "/auth/sign-in",
        payload: { provider: "fake", credential: { subject } },
    });
    expect([200, 201], answer.body).toContain(answer.statusCode);
    const { accessToken } = answer.json<{ accessToken: string }>();

    return { accessToken, headers: { authorization: `Bearer ${accessToken}` } };
}

/** Ends the player's session on a server. */
async function logOut({ app }: Server, { headers }: Session): Promise<void> {
    const answer = await app.inject({ method: "POST", url: "/auth/logout", headers });
    expect(answer.statusCode).toBe(204);
}

/** The account of `session`, or a new one, with a base in the first world and troops for a rally. */
async function player(app: FastifyInstance, session?: Session): Promise<Player> {
    const { accessToken, headers } = session ?? (await createAccount(app));
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const baseId = founded.json<{ id: string }>().id;
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const stored = (await bases.findByIdForUpdate(baseId))!;
        await bases.update({ ...stored, units: { "unit-a": 10 } });
    });

    return { accessToken, headers, baseId };
}

/** Sends a player's request to a server. */
async function act(
    server: Server,
    who: Player,
    method: "GET" | "POST" | "PUT" | "PATCH",
    path: string,
    payload?: object
) {
    return server.app.inject({
        method,
        url: `/bases/${who.baseId}${path}`,
        headers: who.headers,
        payload,
    });
}

/**
 * `leader` founds an alliance on `server`, and every one of `members` joins it there.
 *
 * What a server with live updates publishes of that may come late, also to a socket that opens
 * only after it. So a test that counts messages or reads, or looks at the next message of a type,
 * does it on a server without live updates, which publishes nothing.
 */
async function alliance(server: Server, leader: Player, ...members: Array<Player>) {
    const founded = await act(server, leader, "POST", "/alliance", {
        name: `live-${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(founded.statusCode).toBe(201);
    const allianceId = founded.json<{ id: string }>().id;
    for (const member of members) {
        await admit(server, leader, member, allianceId);
    }

    return allianceId;
}

async function admit(server: Server, leader: Player, member: Player, allianceId: string) {
    expect(
        (await act(server, member, "POST", "/alliance/request", { allianceId })).statusCode
    ).toBe(200);
    const approved = await act(server, leader, "POST", "/alliance/approve", {
        baseId: member.baseId,
    });
    expect(approved.statusCode).toBe(200);
}

type Message = LiveHello | LiveEnvelope | { type: string; alliance?: LiveAllianceView | null };

/** An open socket and everything it got. */
type Client = {
    messages: Array<Message>;
    /** When each message came, by `performance.now()`, in the same order. */
    times: Array<number>;
    /** The code it closed with, once it closes. */
    closed: Promise<number>;
    /** Drops the connection, as a client that went away. */
    terminate: () => void;
    /** Reads nothing more, so it never answers a close either. */
    pause: () => void;
    /** Waits for the first message after those already seen that matches, and returns it. */
    next: (matches: (message: Message) => boolean) => Promise<Message>;
};

/** Opens the live socket of `server` for the player's base, and waits for its hello. */
async function connectLive(server: Server, who: Player): Promise<Client & { hello: LiveHello }> {
    const client = await openLive(server, who);
    const hello = await client.next(() => true);
    if (!isHello(hello)) {
        throw new Error(`the first message was ${JSON.stringify(hello)}`);
    }

    return { ...client, hello };
}

/** Opens the live socket of `server` for the player's base, whose hello may still take a while. */
async function openLive(server: Server, who: Player): Promise<Client> {
    const socket = new WebSocket(`${server.url}/live?baseId=${who.baseId}`, {
        headers: { authorization: `Bearer ${who.accessToken}` },
    });
    onTestFinished(() => socket.terminate());
    const messages: Array<Message> = [];
    const times: Array<number> = [];
    let seen = 0;
    socket.on("message", (data) => {
        messages.push(JSON.parse(textOf(data)));
        times.push(performance.now());
    });
    const closed = new Promise<number>((resolve) => socket.on("close", resolve));
    await new Promise((resolve, reject) => {
        socket.on("open", resolve);
        socket.on("error", reject);
    });

    return {
        messages,
        times,
        closed,
        terminate: () => socket.terminate(),
        pause: () => socket.pause(),
        next: async (matches) => {
            let found: Message | undefined;
            await vi.waitUntil(() => {
                const index = messages.slice(seen).findIndex(matches);
                if (index < 0) {
                    return false;
                }
                found = messages[seen + index];
                seen += index + 1;
                return true;
            }, WAIT);
            return found!;
        },
    };
}

function isHello(message: Message): message is LiveHello {
    return message.type === "hello" && "base" in message;
}

function textOf(data: RawData): string {
    return Array.isArray(data) ? Buffer.concat(data).toString() : Buffer.from(data).toString();
}

const ofType =
    (type: string) =>
    (message: Message): boolean =>
        message.type === type;

/** One item of a feed by its place there: one of before the socket opened may still come late. */
const ofCursor = (type: string, cursor: number) => (message: Message) =>
    message.type === type && "cursor" in message && message.cursor === cursor;

/** A courier as the client gets it: the HTTP item as its data, never an audience. */
const courier = (allianceId: string, type: string, cursor: string | number, data: unknown) => ({
    topic: allianceTopic(allianceId),
    type,
    cursor,
    data,
});

describe("following an alliance", () => {
    it("starts and stops without reconnecting, on join, leave, kick and disband", async () => {
        const [one, other] = [await startServer(), await startServer()];
        const leader = await player(one.app);
        const joiner = await player(one.app);
        const kicked = await player(one.app);
        const leaderSocket = await connectLive(other, leader);
        const joinerSocket = await connectLive(other, joiner);
        const kickedSocket = await connectLive(one, kicked);
        expect(leaderSocket.hello.alliance).toBeNull();

        const allianceId = await alliance(one, leader);
        const founded = await leaderSocket.next(ofType("alliance"));
        expect(founded).toEqual({
            type: "alliance",
            alliance: {
                id: allianceId,
                feedCursor: { members: 1, announcements: null, rallies: 0 },
            },
        });
        await admit(one, leader, joiner, allianceId);
        expect(await joinerSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: {
                id: allianceId,
                feedCursor: { members: 2, announcements: null, rallies: 0 },
            },
        });
        await admit(one, leader, kicked, allianceId);
        await kickedSocket.next(ofType("alliance"));
        // Its own join may come before it follows the alliance, or after; the next one comes.
        await joinerSocket.next(ofCursor("member.joined", 3));

        expect((await act(one, joiner, "POST", "/alliance/leave")).statusCode).toBe(200);
        expect(await joinerSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
        expect(await leaderSocket.next(ofType("member.left"))).toEqual(
            courier(allianceId, "member.left", 4, {
                baseId: joiner.baseId,
                leaderBaseId: leader.baseId,
            })
        );
        expect(
            (await act(one, leader, "POST", "/alliance/kick", { baseId: kicked.baseId })).statusCode
        ).toBe(200);
        expect(await kickedSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
        expect(await leaderSocket.next(ofType("member.left"))).toMatchObject({ cursor: 5 });

        expect((await act(one, leader, "POST", "/alliance/disband")).statusCode).toBe(200);
        expect(await leaderSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
        // A socket that follows no alliance gets nothing of the one it left.
        for (const client of [joinerSocket, kickedSocket, leaderSocket]) {
            expect(client.messages.filter((message) => "topic" in message)).not.toContainEqual(
                expect.objectContaining({ type: "alliance.disbanded" })
            );
        }
        expect(joinerSocket.messages.filter(ofType("member.left"))).toEqual([]);
        expect(kickedSocket.messages.filter(ofType("member.left"))).toEqual([
            expect.objectContaining({ data: expect.objectContaining({ baseId: joiner.baseId }) }),
        ]);
    });

    it.each([
        {
            way: "joins an open alliance",
            letIn: async (server: Server, leader: Player, joiner: Player, allianceId: string) => {
                const opened = await act(server, leader, "PATCH", "/alliance/join-settings", {
                    joinPolicy: "open",
                });
                expect(opened.statusCode).toBe(200);
                const joined = await act(server, joiner, "POST", "/alliance/join", { allianceId });
                expect(joined.statusCode).toBe(200);
            },
        },
        {
            way: "accepts an invite",
            letIn: async (server: Server, leader: Player, joiner: Player, allianceId: string) => {
                const invited = await act(server, leader, "POST", "/alliance/sent-invites", {
                    baseId: joiner.baseId,
                });
                expect(invited.statusCode).toBe(201);
                const accepted = await act(server, joiner, "POST", "/alliance/invites/accept", {
                    allianceId,
                });
                expect(accepted.statusCode).toBe(200);
            },
        },
    ])("starts for a base that $way, and tells the members", async ({ letIn }) => {
        const [one, other] = [await startServer(), await startServer()];
        const [leader, joiner] = [await player(one.app), await player(one.app)];
        const allianceId = await alliance(one, leader);
        const leaderSocket = await connectLive(other, leader);
        const joinerSocket = await connectLive(other, joiner);

        await letIn(one, leader, joiner, allianceId);

        expect(await joinerSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: {
                id: allianceId,
                feedCursor: { members: 2, announcements: null, rallies: 0 },
            },
        });
        expect(await leaderSocket.next(ofCursor("member.joined", 2))).toMatchObject({
            topic: allianceTopic(allianceId),
            data: { baseId: joiner.baseId },
        });
    });

    it("says hello with the alliance and where its feed stands", async () => {
        const server = await startServer();
        const leader = await player(server.app);
        const member = await player(server.app);
        const target = await player(server.app);
        const allianceId = await alliance(server, leader, member);
        const posted = await act(server, leader, "POST", "/alliance/announcements", { text: "hi" });
        await startRally(server, leader, target);
        const { postedAt, id } = posted.json<{ postedAt: string; id: string }>();

        const { hello } = await connectLive(server, member);

        expect(hello.alliance).toEqual({
            id: allianceId,
            feedCursor: {
                members: 2,
                announcements: `${postedAt}/${id}`,
                rallies: 1,
            },
        });
    });

    it("follows the alliance again after messages were missed, such as of its join", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const leader = await player(server.app);
        const joiner = await player(server.app);
        const allianceId = await alliance(server, leader);
        const socket = await connectLive(server, joiner);

        // A server without live updates publishes nothing of the join.
        await admit(quiet, leader, joiner, allianceId);
        await terminateSessions(database, `application_name = '${LIVE_RELAY_APPLICATION_NAME}'`);

        expect(await socket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId, feedCursor: { members: 2 } },
        });
        expect(socket.messages.filter(ofType("resync"))).toHaveLength(1);
    });
});

describe("the feed", () => {
    it("gives every member's socket each item as the HTTP routes show it", async () => {
        const [one, other] = [await startServer(), await startServer()];
        const leader = await player(one.app);
        const member = await player(one.app);
        const target = await player(one.app);
        const outsider = await player(one.app);
        const allianceId = await alliance(one, leader);
        const leaderSocket = await connectLive(one, leader);
        const memberSocket = await connectLive(other, member);
        const outsiderSocket = await connectLive(other, outsider);

        await admit(one, leader, member, allianceId);
        const roster = (await act(other, member, "GET", "/alliance")).json<{
            alliance: { members: Array<AllianceMemberView> };
        }>().alliance.members;
        expect(roster[1]).toMatchObject({ intakeLeft: 500 });
        const joined = courier(allianceId, "member.joined", 2, roster[1]);
        expect(await leaderSocket.next(ofCursor("member.joined", 2))).toEqual(joined);
        // Its own join may come before it follows the alliance; it follows it.
        await memberSocket.next(ofType("alliance"));

        const posted = await act(one, leader, "POST", "/alliance/announcements", { text: "hi" });
        expect(posted.statusCode).toBe(201);
        const [announcement] = (await act(other, member, "GET", "/alliance/announcements")).json<{
            announcements: Array<{ id: string; postedAt: string }>;
        }>().announcements;
        const announced = courier(
            allianceId,
            "announcement.posted",
            `${announcement.postedAt}/${announcement.id}`,
            announcement
        );
        expect(await leaderSocket.next(ofType("announcement.posted"))).toEqual(announced);
        expect(await memberSocket.next(ofType("announcement.posted"))).toEqual(announced);

        await startRally(one, leader, target);
        const [rally] = (await act(other, member, "GET", "/rallies")).json<{
            rallies: Array<{ rallyId: string }>;
        }>().rallies;
        const created = await memberSocket.next(ofType("rally.created"));
        expect(created).toEqual(courier(allianceId, "rally.created", 1, rally));
        expect(await leaderSocket.next(ofType("rally.created"))).toEqual(created);

        // Nothing of it reached the outsider, and nothing on its way does either.
        // Its own alliance's next message comes after all of them.
        await act(one, outsider, "POST", "/alliance", { name: `other-${outsider.baseId}` });
        await outsiderSocket.next(ofType("alliance"));
        await act(one, outsider, "POST", "/alliance/announcements", { text: "mine" });
        await outsiderSocket.next(ofType("announcement.posted"));
        expect(outsiderSocket.messages).not.toContainEqual(
            expect.objectContaining({ topic: allianceTopic(allianceId) })
        );
    });

    it("raises the cursor with each rally, though the later one's server has an earlier clock", async () => {
        const ahead = await startServer({ clock: { now: () => new Date(Date.now() + 30_000) } });
        const behind = await startServer();
        const leader = await player(behind.app);
        const second = await player(behind.app);
        const reader = await player(behind.app);
        const target = await player(behind.app);
        const allianceId = await alliance(behind, leader, second, reader);
        const sockets = [await connectLive(ahead, leader), await connectLive(behind, second)];
        const helloCursors = async () => {
            const hellos = [await connectLive(ahead, reader), await connectLive(behind, reader)];
            return hellos.map(({ hello }) => hello.alliance?.feedCursor.rallies);
        };
        expect(await helloCursors()).toEqual([0, 0]);

        await startRally(ahead, leader, target);
        expect(await helloCursors()).toEqual([1, 1]);
        await startRally(behind, second, target);
        expect(await helloCursors()).toEqual([2, 2]);

        // The later rally did start at an earlier time.
        const { rows } = await database.$client.query<{ leader_base_id: string }>(
            "select leader_base_id from rallies where alliance_id = $1 order by started_at",
            [allianceId]
        );
        expect(rows.map((row) => row.leader_base_id)).toEqual([second.baseId, leader.baseId]);
        for (const socket of sockets) {
            for (const [index, { baseId }] of [leader, second].entries()) {
                expect(await socket.next(ofType("rally.created"))).toMatchObject({
                    cursor: index + 1,
                    data: { leaderBaseId: baseId },
                });
            }
        }
        // It doesn't fall either when rallies that are over are deleted.
        await database.$client.query("delete from base_attacks");
        await database.$client.query("delete from rallies");
        expect(await helloCursors()).toEqual([2, 2]);
    });

    it("lists a rally and a join that the hello counts, though their server's clock is ahead", async () => {
        const ahead = await startServer({ clock: { now: () => new Date(Date.now() + 30_000) } });
        const behind = await startServer();
        const leader = await player(behind.app);
        const joiner = await player(behind.app);
        const target = await player(behind.app);
        await alliance(behind, leader, joiner);
        await startRally(ahead, leader, target);

        // The hello counts it, so the client reads the route, and skips the rally's own message.
        const { hello } = await connectLive(behind, leader);
        expect(hello.alliance).toMatchObject({ feedCursor: { rallies: 1 } });
        const listed = async () => {
            const answer = await act(behind, leader, "GET", "/rallies");
            return answer.json<{ rallies: Array<RallyView> }>().rallies;
        };
        const [rally, ...others] = await listed();
        expect(others).toEqual([]);
        expect(rally).toMatchObject({ phase: "gathering", participantBaseIds: [leader.baseId] });

        const joined = await act(ahead, joiner, "POST", `/rallies/${rally.rallyId}/join`, {
            army: { "unit-a": 1 },
        });
        expect(joined.statusCode, joined.body).toBe(201);
        expect(await listed()).toEqual([
            { ...rally, participantBaseIds: [leader.baseId, joiner.baseId] },
        ]);
    });

    it("tells the members when the account of one is deleted, and its base leaves", async () => {
        const server = await startServer({
            accountDeletionGraceDays: 0,
            maintenanceToken: "maintenance",
        });
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(server, leader, member);
        const leaderSocket = await connectLive(server, leader);

        const asked = await server.app.inject({
            method: "POST",
            url: "/accounts/me/deletion",
            headers: member.headers,
        });
        expect(asked.statusCode).toBe(201);
        // Past the margin for servers' clocks, so that maintenance carries it out.
        aheadMs = 10_000;
        const pruned = await server.app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.json()).toMatchObject({ deletedAccounts: 1 });

        expect(await leaderSocket.next(ofType("member.left"))).toEqual(
            courier(allianceId, "member.left", 3, {
                baseId: member.baseId,
                leaderBaseId: leader.baseId,
            })
        );
    });

    it("gives a kicked member nothing that commits after the kick, though its news never comes", async () => {
        // The kick goes through a server that publishes nothing, as if its message were lost.
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const leader = await player(server.app);
        const kicked = await player(server.app);
        const staying = await player(server.app);
        const allianceId = await alliance(server, leader, kicked, staying);
        const kickedSocket = await connectLive(server, kicked);
        const stayingSocket = await connectLive(server, staying);

        // The kick takes the alliance's row first, and the post waits behind it.
        const holder = await database.$client.connect();
        await holder.query("begin");
        await holder.query(`select 1 from alliances where id = $1 for update`, [allianceId]);
        const kick = act(quiet, leader, "POST", "/alliance/kick", { baseId: kicked.baseId });
        await expectRowLockWaiters(database, "alliances", 1);
        const post = act(server, leader, "POST", "/alliance/announcements", { text: "after" });
        await expectRowLockWaiters(database, "alliances", 2);
        await holder.query("commit");
        holder.release();
        expect((await kick).statusCode).toBe(200);
        expect((await post).statusCode).toBe(201);

        await stayingSocket.next(ofType("announcement.posted"));
        expect(await kickedSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
        expect(kickedSocket.messages.filter(ofType("announcement.posted"))).toEqual([]);
    });

    it("reads each roster once per change of members, and publishes once per item", async () => {
        const servers = [await startServer(), await startServer(), await startServer()];
        const leader = await player(servers[0].app);
        const members = [leader];
        for (let index = 0; index < 5; index += 1) {
            members.push(await player(servers[0].app));
        }
        const quiet = await startServer({ live: false });
        const allianceId = await alliance(quiet, leader, ...members.slice(1));
        const sockets = [];
        for (const [index, member] of members.entries()) {
            sockets.push(await connectLive(servers[index % 3], member));
            sockets.push(await connectLive(servers[(index + 1) % 3], member));
        }
        const rosterReads = vi.spyOn(LiveService.prototype, "rosterOf");
        const publishes = vi.spyOn(PgLiveRelay.prototype, "publish");
        onTestFinished(() => vi.restoreAllMocks());

        for (let post = 0; post < 3; post += 1) {
            aheadMs += PAST_ANNOUNCEMENT_WAIT_MS;
            const posted = await act(servers[post], leader, "POST", "/alliance/announcements", {
                text: `post ${post}`,
            });
            expect(posted.statusCode).toBe(201);
            await Promise.all(sockets.map((socket) => socket.next(ofType("announcement.posted"))));
        }

        // Each server read the roster before its first message, and never again.
        expect(rosterReads.mock.calls.filter(([id]) => id === allianceId)).toHaveLength(
            servers.length
        );
        expect(
            publishes.mock.calls.filter(([topic]) => topic === allianceTopic(allianceId))
        ).toHaveLength(3);
    });
});

/**
 * Changes an alliance's members with the statements of a server from before live updates, such as
 * the first deploy of them replaces: it takes the alliance's lock, knows nothing of
 * `membership_version`, and publishes nothing.
 */
async function theOldWay(
    allianceId: string,
    ...statements: Array<[sql: string, values: Array<unknown>]>
): Promise<void> {
    const client = await database.$client.connect();
    try {
        await client.query("begin");
        await client.query("select id from alliances where id = $1 for update", [allianceId]);
        for (const [sql, values] of statements) {
            await client.query(sql, values);
        }
        await client.query("commit");
    } finally {
        client.release();
    }
}

/** Ends every stint in the alliance but those of `kept`, as that server's leave and kick do. */
const endStints = (allianceId: string, kept: Array<Player>): [string, Array<unknown>] => [
    `update alliance_memberships set left_at = $1
        where alliance_id = $2 and left_at is null and base_id <> all($3)`,
    [new Date(Date.now() + aheadMs), allianceId, kept.map(({ baseId }) => baseId)],
];

const startStint = (allianceId: string, { baseId }: Player): [string, Array<unknown>] => [
    "insert into alliance_memberships (base_id, alliance_id, joined_at) values ($1, $2, $3)",
    [baseId, allianceId, new Date(Date.now() + aheadMs)],
];

const deleteAlliance = (allianceId: string): [string, Array<unknown>] => [
    "delete from alliances where id = $1",
    [allianceId],
];

/** Starts a rally at the target's base. */
async function startRally(server: Server, leader: Player, target: Player): Promise<void> {
    const started = await act(server, leader, "POST", "/rallies", {
        baseId: target.baseId,
        army: { "unit-a": 2 },
        waitSeconds: WAIT_SECONDS,
    });
    expect(started.statusCode, started.body).toBe(201);
}

async function announce(server: Server, who: Player, text: string): Promise<void> {
    aheadMs += PAST_ANNOUNCEMENT_WAIT_MS;
    const posted = await act(server, who, "POST", "/alliance/announcements", { text });
    expect(posted.statusCode).toBe(201);
}

describe("beside a server of the version before", () => {
    it("gives a member it removed nothing that is posted after", async () => {
        const server = await startServer();
        const leader = await player(server.app);
        const removed = await player(server.app);
        const staying = await player(server.app);
        const allianceId = await alliance(server, leader, removed, staying);
        const removedSocket = await connectLive(server, removed);
        const stayingSocket = await connectLive(server, staying);
        // With it the server has read the roster that has all three.
        await announce(server, leader, "before");
        await removedSocket.next(ofType("announcement.posted"));

        await theOldWay(allianceId, endStints(allianceId, [leader, staying]));
        await announce(server, leader, "after");

        await stayingSocket.next((message) => isPost(message, "after"));
        // The message that wasn't for it took it off the feed.
        const last = await removedSocket.next(
            (message) => message.type === "alliance" || isPost(message, "after")
        );
        expect(last).toEqual({ type: "alliance", alliance: null });
        expect(removedSocket.messages.filter((message) => isPost(message, "after"))).toEqual([]);
    });

    it("gives a member it let in what is posted once it connects", async () => {
        const server = await startServer();
        const leader = await player(server.app);
        const joiner = await player(server.app);
        const allianceId = await alliance(server, leader);
        const leaderSocket = await connectLive(server, leader);
        // With it the server has read the roster that has only the leader.
        await announce(server, leader, "before");
        await leaderSocket.next(ofType("announcement.posted"));

        await theOldWay(allianceId, startStint(allianceId, joiner));
        const joinerSocket = await connectLive(server, joiner);
        expect(joinerSocket.hello.alliance).toMatchObject({ id: allianceId });
        await announce(server, leader, "after");

        await leaderSocket.next((message) => isPost(message, "after"));
        await joinerSocket.next(
            (message) => message.type === "alliance" || isPost(message, "after")
        );
        expect(joinerSocket.messages.map(({ type }) => type)).toEqual([
            "hello",
            "announcement.posted",
        ]);
    });

    it("counts a rally it started in the cursor of the rallies", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const leader = await player(server.app);
        const target = await player(server.app);
        const allianceId = await alliance(quiet, leader);
        await startRally(quiet, leader, target);
        const socket = await connectLive(server, leader);
        expect(socket.hello.alliance).toMatchObject({ feedCursor: { rallies: 1 } });

        // Such a server knows nothing of `rallies_started`. One from before a launch was an arrival
        // can start none any more, so this one gives the launch an id.
        await theOldWay(allianceId, [
            `insert into rallies (id, launch_id, world_id, alliance_id, target, leader_base_id, leader,
                    started_at, launch_at, arrives_at)
                select $2, $2, world_id, alliance_id, target, leader_base_id, leader,
                    started_at, launch_at, arrives_at
                from rallies where alliance_id = $1`,
            [allianceId, crypto.randomUUID()],
        ]);

        const { hello } = await connectLive(server, leader);
        expect(hello.alliance).toMatchObject({ feedCursor: { rallies: 2 } });
        // The next one skips a number, so a client that heard nothing of that one sees a gap.
        await startRally(server, leader, target);
        expect(await socket.next(ofType("rally.created"))).toMatchObject({ cursor: 3 });
    });

    it("gives the members of an alliance it disbanded nothing more", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const relay = await startRelay();
        const leader = await player(server.app);
        const member = await player(server.app);
        const other = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const memberSocket = await connectLive(server, member);
        const otherSocket = await connectLive(server, other);
        await announce(server, leader, "before");
        await memberSocket.next(ofType("announcement.posted"));

        await theOldWay(allianceId, endStints(allianceId, []), deleteAlliance(allianceId));
        const refused = await act(server, leader, "POST", "/alliance/announcements", {
            text: "after",
        });
        expect(refused.statusCode).toBe(409);
        await alliance(server, other);
        await otherSocket.next(ofType("alliance"));
        await announce(server, other, "after");
        await otherSocket.next(ofType("announcement.posted"));
        await relay.publish(baseTopic(member.baseId), { type: "test.heard", cursor: 1 });
        await memberSocket.next(ofType("test.heard"));

        // Nobody told it of the disband either: it learns that after a gap, or when it reconnects.
        expect(memberSocket.messages.map(({ type }) => type)).toEqual([
            "hello",
            "announcement.posted",
            "test.heard",
        ]);
        await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);
        expect(await memberSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
    });
});

/** The version now; null when the alliance is gone. */
const versionOf = async (allianceId: string) =>
    (await new PgUnitOfWork(database).run(({ alliances }) => alliances.rosterOf(allianceId)))
        ?.membershipVersion ?? null;

/** Hears the alliance's topic from now on; the answer waits for `count` messages of it. */
function hearAlliance(relay: PgLiveRelay, allianceId: string) {
    const messages: Array<LiveEnvelope> = [];
    relay.subscribe(allianceTopic(allianceId), (message) => messages.push(message));
    return async (count: number) => {
        await vi.waitUntil(() => messages.length >= count, WAIT);
        return messages.map(({ type, cursor, audience }) => ({ type, cursor, audience }));
    };
}

describe("the membership version", () => {
    it("rises by one with each change of the members, and is what the change publishes", async () => {
        const server = await startServer({
            accountDeletionGraceDays: 0,
            maintenanceToken: "maintenance",
        });
        const quiet = await startServer({ live: false });
        const leader = await player(server.app);
        const [leaves, kicked, deleted] = [
            await player(server.app),
            await player(server.app),
            await player(server.app),
        ];
        const allianceId = await alliance(quiet, leader);
        expect(await versionOf(allianceId)).toBe(1);
        const messages = hearAlliance(await startRelay(), allianceId);

        for (const [index, member] of [leaves, kicked, deleted].entries()) {
            await admit(server, leader, member, allianceId);
            expect(await versionOf(allianceId)).toBe(2 + index);
        }
        expect((await act(server, leaves, "POST", "/alliance/leave")).statusCode).toBe(200);
        expect(await versionOf(allianceId)).toBe(5);
        const kick = await act(server, leader, "POST", "/alliance/kick", { baseId: kicked.baseId });
        expect(kick.statusCode).toBe(200);
        expect(await versionOf(allianceId)).toBe(6);
        // Changes nothing about who is a member.
        const described = await act(server, leader, "PUT", "/alliance/description", {
            description: "calm",
        });
        expect(described.statusCode).toBe(200);
        expect(await versionOf(allianceId)).toBe(6);

        const asked = await server.app.inject({
            method: "POST",
            url: "/accounts/me/deletion",
            headers: deleted.headers,
        });
        expect(asked.statusCode).toBe(201);
        // Past the margin for servers' clocks, so that maintenance carries it out.
        aheadMs += 10_000;
        const pruned = await server.app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pruned.json()).toMatchObject({ deletedAccounts: 1 });
        expect(await versionOf(allianceId)).toBe(7);

        expect(await messages(6)).toEqual([
            { type: "member.joined", cursor: 2, audience: 2 },
            { type: "member.joined", cursor: 3, audience: 3 },
            { type: "member.joined", cursor: 4, audience: 4 },
            { type: "member.left", cursor: 5, audience: 5 },
            { type: "member.left", cursor: 6, audience: 6 },
            { type: "member.left", cursor: 7, audience: 7 },
        ]);
    });

    it("rises for each alliance whose stints begin or end, whoever writes them", async () => {
        const server = await startServer();
        const leader = await player(server.app);
        const members = [await player(server.app), await player(server.app)];
        const other = await player(server.app);
        const allianceId = await alliance(server, leader, ...members);
        const otherId = await alliance(server, other);
        const versions = async () => [await versionOf(allianceId), await versionOf(otherId)];
        expect(await versions()).toEqual([3, 1]);

        // Several members in one statement raise it once.
        await theOldWay(allianceId, endStints(allianceId, [leader]));
        expect(await versions()).toEqual([4, 1]);
        // Stints that ended are history: neither a new date nor their deletion changes a member.
        await database.$client.query(
            "update alliance_memberships set left_at = now() where left_at is not null"
        );
        await database.$client.query("delete from alliance_memberships where left_at is not null");
        expect(await versions()).toEqual([4, 1]);

        await database.$client.query(
            `insert into alliance_memberships (base_id, alliance_id, joined_at)
                select unnest($1::uuid[]), $2, now()`,
            [members.map(({ baseId }) => baseId), allianceId]
        );
        expect(await versions()).toEqual([5, 1]);
        await database.$client.query(
            "update alliance_memberships set alliance_id = $1 where base_id = $2",
            [otherId, members[0].baseId]
        );
        expect(await versions()).toEqual([6, 2]);
        await database.$client.query("delete from alliance_memberships where alliance_id = $1", [
            otherId,
        ]);
        expect(await versions()).toEqual([6, 3]);
    });

    it("counts two changes at once, one of them the old way", async () => {
        const server = await startServer();
        const quiet = await startServer({ live: false });
        const leader = await player(server.app);
        const removed = await player(server.app);
        const joiner = await player(server.app);
        const allianceId = await alliance(quiet, leader, removed);
        const requested = await act(server, joiner, "POST", "/alliance/request", { allianceId });
        expect(requested.statusCode).toBe(200);
        const messages = hearAlliance(await startRelay(), allianceId);

        // The old kick has changed the member but not committed, and the approval waits for it.
        const old = await database.$client.connect();
        await old.query("begin");
        await old.query("select id from alliances where id = $1 for update", [allianceId]);
        await old.query(
            "update alliance_memberships set left_at = now() where base_id = $1 and left_at is null",
            [removed.baseId]
        );
        const approval = act(server, leader, "POST", "/alliance/approve", {
            baseId: joiner.baseId,
        });
        await expectRowLockWaiters(database, "alliances", 1);
        await old.query("commit");
        old.release();
        expect((await approval).statusCode).toBe(200);

        expect(await versionOf(allianceId)).toBe(4);
        expect(await messages(1)).toEqual([{ type: "member.joined", cursor: 4, audience: 4 }]);
    });
});

/** A message on an alliance's topic for its members at version 2 and later. */
const rang = (cursor: number) => ({ type: "test.rang", cursor, audience: 2 });

describe("when reads fail or are slow", () => {
    it("has a joiner whose alliance it couldn't read follow it once it can", async () => {
        const server = await startServer({ databaseLimits: { lockMs: 300 } });
        const other = await startServer();
        const leader = await player(server.app);
        const joiner = await player(server.app);
        const allianceId = await alliance(server, leader);
        const joinerSocket = await connectLive(server, joiner);

        // The read of the joiner's alliance reads where its announcements stand, and fails.
        const release = await lockTable("alliance_announcements");
        await admit(other, leader, joiner, allianceId);
        await joinerSocket.next(ofType("resync"));
        await release();

        expect(await joinerSocket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId, feedCursor: { members: 2 } },
        });
        const posted = await act(other, leader, "POST", "/alliance/announcements", { text: "hi" });
        expect(posted.statusCode).toBe(201);
        expect(await joinerSocket.next(ofType("announcement.posted"))).toMatchObject({
            data: { text: "hi" },
        });
    });

    it("reads a base's alliance again after pauses, then closes its sockets with 1013", async () => {
        const server = await startServer({ databaseLimits: { lockMs: 300 } });
        const other = await startServer();
        const leader = await player(server.app);
        const stays = await player(server.app);
        const leaves = await player(server.app);
        const allianceId = await alliance(server, leader);
        const staysSocket = await connectLive(server, stays);
        const leavesSocket = await connectLive(server, leaves);
        const reads = vi.spyOn(LiveService.prototype, "allianceFeedOf");
        onTestFinished(() => vi.restoreAllMocks());
        const readsOf = (who: Player) =>
            reads.mock.calls.filter(([baseId]) => baseId === who.baseId).length;

        await lockTable("alliance_announcements");
        await admit(other, leader, stays, allianceId);
        await admit(other, leader, leaves, allianceId);
        // A socket that closes stops the retries of its base.
        await leavesSocket.next(ofType("resync"));
        leavesSocket.terminate();

        expect(await staysSocket.closed).toBe(1013);
        // One read, and one after each of the pauses of 1, 2 and 4 seconds.
        expect(readsOf(stays)).toBe(4);
        expect(readsOf(leaves)).toBe(1);
        expect(staysSocket.messages.filter(ofType("alliance"))).toEqual([]);
        expect(staysSocket.messages.filter(ofType("resync")).length).toBeGreaterThanOrEqual(2);
    });

    it("reads the alliances of all bases again in one read, and closes no socket", async () => {
        const quiet = await startServer({ live: false });
        const log: Array<string> = [];
        const server = await startServer({
            logger: serverLogger({ write: (line: string) => void log.push(line) }),
        });
        const members = [];
        for (let index = 0; index < 5; index += 1) {
            members.push(await player(server.app));
        }
        const [leader] = members;
        const joiner = await player(server.app);
        const allianceId = await alliance(quiet, leader, ...members.slice(1));
        const sockets = [];
        for (const who of [...members, joiner]) {
            sockets.push(await connectLive(server, who));
        }
        const joinerSocket = sockets[members.length];
        const codes: Array<number> = [];
        for (const { closed } of sockets) {
            void closed.then((code) => codes.push(code));
        }
        // It hears nothing of this join.
        await admit(quiet, leader, joiner, allianceId);

        // Every read fails, until the third one for all bases.
        const reads = ownReads();
        const readAll = reads.alliancesOf.bind(reads);
        const readFeed = reads.allianceFeedOf.bind(reads);
        const checks = vi.spyOn(LiveService.prototype, "alliancesOf");
        const baseReads = vi.spyOn(LiveService.prototype, "allianceFeedOf");
        onTestFinished(() => vi.restoreAllMocks());
        const isAway = () => checks.mock.calls.length < 3;
        checks.mockImplementation(async (baseIds) => {
            if (isAway()) {
                throw new Error("unreadable");
            }
            return readAll(baseIds);
        });
        baseReads.mockImplementation(async (baseId) => {
            if (isAway()) {
                throw new Error("unreadable");
            }
            return readFeed(baseId);
        });
        log.length = 0;
        await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);

        expect(await joinerSocket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId, feedCursor: { members: 6 } },
        });
        expect(checks).toHaveBeenCalledTimes(3);
        for (const [baseIds] of checks.mock.calls) {
            expect(baseIds.toSorted()).toEqual(
                [...members, joiner].map(({ baseId }) => baseId).toSorted()
            );
        }
        // Only the one that moved: to follow its alliance, and to tell where the feed stands then.
        expect(baseReads.mock.calls).toEqual([[joiner.baseId], [joiner.baseId]]);
        expect(log.filter((line) => line.includes("the alliances of live sockets"))).toHaveLength(
            2
        );
        expect(codes).toEqual([]);
        for (const socket of sockets) {
            expect(socket.messages.filter(ofType("resync"))).toHaveLength(1);
        }
    });

    it("reads the alliances of more bases at once than a query takes values", async () => {
        const server = await startServer({ live: false });
        const leader = await player(server.app);
        const allianceId = await alliance(server, leader);
        const others = Array.from({ length: MAX_QUERY_VALUES }, () => crypto.randomUUID());

        expect(await ownReads().alliancesOf([...others, leader.baseId])).toMatchObject([
            { baseId: leader.baseId, allianceId },
        ]);
    });

    it("sends resync for every message it drops, at most one every 3 seconds", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const relay = await startRelay();
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const socket = await connectLive(server, member);
        vi.spyOn(LiveService.prototype, "rosterOf").mockRejectedValue(new Error("unreadable"));
        onTestFinished(() => vi.restoreAllMocks());
        const resyncTimes = () =>
            socket.times.filter((_, index) => socket.messages[index].type === "resync");

        await relay.publish(allianceTopic(allianceId), rang(1));
        await socket.next(ofType("resync"));
        // Dropped after the first resync: it brings another, once 3 seconds have passed.
        await relay.publish(allianceTopic(allianceId), rang(2));
        await relay.publish(allianceTopic(allianceId), rang(3));
        await socket.next(ofType("resync"));
        await relay.publish(allianceTopic(allianceId), rang(4));
        await socket.next(ofType("resync"));

        const times = resyncTimes();
        expect(times).toHaveLength(3);
        for (let index = 1; index < times.length; index += 1) {
            // A little less, for the timers' and the network's jitter.
            expect(times[index] - times[index - 1]).toBeGreaterThan(2900);
        }
        expect(socket.messages.filter(ofType("test.rang"))).toEqual([]);
    });

    it("leaves the pool to requests while every alliance waits for its roster", async () => {
        const server = await startServer({
            databasePoolSize: 3,
            databaseLimits: { connectionMs: 1000, lockMs: 10_000 },
        });
        const quiet = await startServer({ live: false });
        const relay = await startRelay();
        const leaders = [];
        for (let index = 0; index < 6; index += 1) {
            const leader = await player(server.app);
            const allianceId = await alliance(quiet, leader);
            leaders.push({ leader, allianceId, socket: await connectLive(server, leader) });
        }

        const release = await lockTable("alliance_memberships");
        for (const { allianceId } of leaders) {
            await relay.publish(allianceTopic(allianceId), {
                type: "test.rang",
                cursor: 1,
                audience: 1,
            });
        }
        // Their reads go one at a time: one waits for the lock, the others for it.
        await expectLockWaiters(1);
        // A request that reads nothing of alliances still gets a connection.
        const answer = await server.app.inject({
            method: "GET",
            url: "/accounts/me",
            headers: leaders[0].leader.headers,
        });
        expect(answer.statusCode).toBe(200);
        await expectLockWaiters(1);
        await release();

        for (const { socket } of leaders) {
            await socket.next(ofType("test.rang"));
        }
    });

    it("gives a member kicked while its roster was read nothing after the kick", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const leader = await player(server.app);
        const kicked = await player(server.app);
        const staying = await player(server.app);
        await alliance(quiet, leader, kicked, staying);
        const kickedSocket = await connectLive(server, kicked);
        const stayingSocket = await connectLive(server, staying);
        // The first read of the roster is of before the kick, and returns after it.
        const read = heldRead((id: string) => ownReads().rosterOf(id));
        vi.spyOn(LiveService.prototype, "rosterOf").mockImplementationOnce(read.answer);

        const before = await act(server, leader, "POST", "/alliance/announcements", {
            text: "before",
        });
        expect(before.statusCode).toBe(201);
        await read.taken;
        const kick = await act(server, leader, "POST", "/alliance/kick", {
            baseId: kicked.baseId,
        });
        expect(kick.statusCode).toBe(200);
        aheadMs += PAST_ANNOUNCEMENT_WAIT_MS;
        const after = await act(server, leader, "POST", "/alliance/announcements", {
            text: "after",
        });
        expect(after.statusCode).toBe(201);
        read.release();

        await stayingSocket.next(
            (message) => message.type === "announcement.posted" && isPost(message, "after")
        );
        expect(await kickedSocket.next(ofType("announcement.posted"))).toMatchObject({
            data: { text: "before" },
        });
        expect(await kickedSocket.next(ofType("alliance"))).toEqual({
            type: "alliance",
            alliance: null,
        });
        expect(kickedSocket.messages.filter((message) => isPost(message, "after"))).toEqual([]);
    });
});

/** The reads of a server's sockets, on the test's own connection. */
const ownReads = () => {
    const clock = { now: () => new Date() };
    return new LiveService(clock, new PgUnitOfWork(database), new LiveTickets("test", clock));
};

/**
 * A stand-in for one read of a server: it reads at once, and answers once `release` is called.
 * `taken` resolves when it has read.
 *
 * It stands in for the next read, whichever message that is for. So what the test did before must
 * not cause one: a join's own message may come late, and either takes this read or leaves the
 * server a roster with which it needs none. Such a join goes through a server without live
 * updates, which publishes nothing.
 */
function heldRead<Input, Value>(read: (input: Input) => Promise<Value>) {
    const taken = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    onTestFinished(() => {
        gate.resolve();
        vi.restoreAllMocks();
    });

    return {
        taken: taken.promise,
        release: () => gate.resolve(),
        answer: async (input: Input) => {
            const value = await read(input);
            taken.resolve();
            await gate.promise;
            return value;
        },
    };
}

/** What the client was told last of its alliance, by its hello or since. */
const lastTold = ({ messages }: Client) =>
    messages.findLast((message): message is LiveHello => "alliance" in message)?.alliance;

/** A server with the joiner's socket, another where the rest happens, and what that publishes. */
async function joining() {
    const [server, other] = [await startServer(), await startServer()];
    const relay = await startRelay();
    const leader = await player(other.app);
    const joiner = await player(other.app);
    const allianceId = await alliance(other, leader);
    const socket = await connectLive(server, joiner);
    const published: Array<string> = [];
    for (const topic of [allianceTopic(allianceId), membershipTopic(joiner.baseId)]) {
        relay.subscribe(topic, ({ type }) => published.push(type));
    }

    return {
        server,
        other,
        relay,
        leader,
        joiner,
        allianceId,
        socket,
        /** Waits until the joiner's server has got a message of `type` about the alliance. */
        heard: async (type: string) => {
            await vi.waitUntil(() => published.includes(type), WAIT);
            // All servers get all messages in one order, so this one comes after it.
            await relay.publish(baseTopic(joiner.baseId), { type: "test.heard", cursor: 1 });
            await socket.next(ofType("test.heard"));
        },
    };
}

describe("when a base moves while its server reads", () => {
    it.each([
        ["is kicked", "member.left"],
        ["loses its alliance to a disband", "alliance.disbanded"],
    ])("ends with no alliance for a joiner who %s meanwhile", async (_name, type) => {
        const { other, leader, joiner, allianceId, socket, heard } = await joining();
        const read = heldRead((baseId: string) => ownReads().allianceFeedOf(baseId));
        vi.spyOn(LiveService.prototype, "allianceFeedOf").mockImplementationOnce(read.answer);

        await admit(other, leader, joiner, allianceId);
        await read.taken;
        const ended =
            type === "member.left"
                ? await act(other, leader, "POST", "/alliance/kick", { baseId: joiner.baseId })
                : await act(other, leader, "POST", "/alliance/disband");
        expect(ended.statusCode).toBe(200);
        await heard(type);
        read.release();

        expect(await socket.next(ofType("alliance"))).toEqual({ type: "alliance", alliance: null });
        expect(lastTold(socket)).toBeNull();
    });

    it("reads a base again when it joined while its server read where it was", async () => {
        const { server, other, relay, leader, joiner, allianceId, socket, heard } = await joining();
        const read = heldRead((baseId: string) => ownReads().allianceFeedOf(baseId));
        const hello = heldRead((baseId: string) => ownReads().hello(baseId));
        vi.spyOn(LiveService.prototype, "allianceFeedOf").mockImplementationOnce(read.answer);
        vi.spyOn(LiveService.prototype, "hello").mockImplementationOnce(hello.answer);

        // Both are of before the join: the read for a notice, and the hello of another socket.
        await relay.publish(membershipTopic(joiner.baseId), { type: "test.notice", cursor: 0 });
        await read.taken;
        const connecting = connectLive(server, joiner);
        await hello.taken;
        await admit(other, leader, joiner, allianceId);
        await heard("membership.changed");
        read.release();
        hello.release();

        expect(await socket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId },
        });
        expect((await connecting).hello.alliance).toMatchObject({ id: allianceId });
    });

    it.each([
        ["is kicked", "/alliance/kick"],
        ["loses its alliance to a disband", "/alliance/disband"],
    ])("lets go of a base that %s when the members can't be read then", async (_name, path) => {
        const [server, other] = [await startServer(), await startServer()];
        const quiet = await startServer({ live: false });
        const leader = await player(other.app);
        const member = await player(other.app);
        await alliance(quiet, leader, member);
        const socket = await connectLive(server, member);
        const rosters = vi.spyOn(LiveService.prototype, "rosterOf");
        onTestFinished(() => vi.restoreAllMocks());
        rosters.mockRejectedValueOnce(new Error("unreadable"));

        const body = path === "/alliance/kick" ? { baseId: member.baseId } : undefined;
        expect((await act(other, leader, "POST", path, body)).statusCode).toBe(200);

        expect(await socket.next(ofType("alliance"))).toEqual({ type: "alliance", alliance: null });
        expect(socket.messages.filter(ofType("resync"))).toHaveLength(1);
        // Nothing on the alliance's topic told it: that read failed, and no other came.
        expect(rosters).toHaveBeenCalledTimes(1);
    });

    it("tells a joiner of a post from before it listened, in its cursor", async () => {
        const { other, leader, joiner, allianceId, socket, heard } = await joining();
        const read = heldRead((baseId: string) => ownReads().allianceFeedOf(baseId));
        vi.spyOn(LiveService.prototype, "allianceFeedOf").mockImplementationOnce(read.answer);

        await admit(other, leader, joiner, allianceId);
        await read.taken;
        const posted = await act(other, leader, "POST", "/alliance/announcements", { text: "hi" });
        const { postedAt, id } = posted.json<{ postedAt: string; id: string }>();
        await heard("announcement.posted");
        read.release();

        expect(await socket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId, feedCursor: { announcements: `${postedAt}/${id}` } },
        });
    });

    it("gives a joiner what came before it was told of its alliance, after that", async () => {
        const { server, other, relay, leader, joiner, allianceId, socket } = await joining();
        const leaderSocket = await connectLive(server, leader);
        // The joiner's second read, once its socket listens.
        const reads = ownReads();
        const readFeed = reads.allianceFeedOf.bind(reads);
        const read = heldRead(readFeed);
        let joinerReads = 0;
        vi.spyOn(LiveService.prototype, "allianceFeedOf").mockImplementation((baseId) => {
            joinerReads += baseId === joiner.baseId ? 1 : 0;
            return joinerReads === 2 && baseId === joiner.baseId
                ? read.answer(baseId)
                : readFeed(baseId);
        });

        await admit(other, leader, joiner, allianceId);
        // With it the server has read the roster that has the joiner.
        await leaderSocket.next(ofType("member.joined"));
        await read.taken;
        await relay.publish(allianceTopic(allianceId), rang(1));
        await leaderSocket.next(ofType("test.rang"));
        expect(lastTold(socket)).toBeNull();
        read.release();

        await socket.next(ofType("test.rang"));
        const types = socket.messages.map((message) => message.type);
        expect(types.indexOf("alliance")).toBeGreaterThan(0);
        expect(types.indexOf("alliance")).toBeLessThan(types.indexOf("test.rang"));
    });

    it("follows what its hello said, when the base left while the socket connected", async () => {
        // The kick goes through a server that publishes nothing, as if its message were lost.
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const read = heldRead((ids: ReadonlyArray<string>) => ownReads().alliancesOf(ids));
        vi.spyOn(LiveService.prototype, "alliancesOf").mockImplementationOnce(read.answer);

        const connecting = connectLive(server, member);
        await read.taken;
        const kick = await act(quiet, leader, "POST", "/alliance/kick", { baseId: member.baseId });
        expect(kick.statusCode).toBe(200);
        read.release();
        const socket = await connecting;
        expect(socket.hello.alliance).toBeNull();
        // As in a pack without a wait between two alliances.
        await database.$client.query("delete from alliance_memberships where left_at is not null");
        await admit(server, leader, member, allianceId);

        expect(await socket.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId, feedCursor: { members: 4 } },
        });
    });

    it("gives a member a message though its server knew of newer members than its roster", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const relay = await startRelay();
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const sockets = [await connectLive(server, leader), await connectLive(server, member)];
        await relay.publish(allianceTopic(allianceId), rang(1));
        await Promise.all(sockets.map(({ next }) => next(ofType("test.rang"))));
        // The roster it has is of version 2. A join makes it 3, and a late notice of the member's
        // own makes the server read that.
        await admit(quiet, leader, await player(quiet.app), allianceId);
        const reads = vi.spyOn(LiveService.prototype, "allianceFeedOf");
        onTestFinished(() => vi.restoreAllMocks());
        await relay.publish(membershipTopic(member.baseId), {
            type: "membership.changed",
            cursor: 1,
        });
        await vi.waitUntil(() => reads.mock.settledResults[0]?.type === "fulfilled", WAIT);

        await relay.publish(allianceTopic(allianceId), rang(2));

        for (const socket of sockets) {
            expect(await socket.next(ofType("test.rang"))).toMatchObject({ cursor: 2 });
        }
    });

    it("gives the members a message though newer members came while it read its roster", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer();
        const relay = await startRelay();
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const socket = await connectLive(server, leader);
        const read = heldRead((id: string) => ownReads().rosterOf(id));
        vi.spyOn(LiveService.prototype, "rosterOf").mockImplementationOnce(read.answer);

        await relay.publish(allianceTopic(allianceId), rang(1));
        await read.taken;
        await admit(quiet, leader, await player(quiet.app), allianceId);
        // Its hello reads the newer version.
        const later = await connectLive(server, member);
        expect(later.hello.alliance).toMatchObject({ feedCursor: { members: 3 } });
        read.release();

        await Promise.all([socket, later].map(({ next }) => next(ofType("test.rang"))));
        expect(socket.messages.filter(ofType("resync"))).toEqual([]);
    });
});

/**
 * A server with an open socket and one that connects for the same base, whose first hello is
 * read and held back; another server where the rest happens.
 */
async function connectingWithHeldHello({ joined }: { joined: boolean }) {
    const [server, other] = [await startServer(), await startServer()];
    const quiet = await startServer({ live: false });
    const leader = await player(other.app);
    const member = await player(other.app);
    const allianceId = await alliance(quiet, leader, ...(joined ? [member] : []));
    const open = await connectLive(server, member);
    const hello = heldRead((baseId: string) => ownReads().hello(baseId));
    vi.spyOn(LiveService.prototype, "hello").mockImplementationOnce(hello.answer);
    const connecting = await openLive(server, member);
    await hello.taken;

    return { server, other, quiet, leader, member, allianceId, open, connecting, hello };
}

/** The leader kicks a member, who may join again at once. */
async function kickMember(server: Server, leader: Player, { baseId }: Player): Promise<void> {
    const kicked = await act(server, leader, "POST", "/alliance/kick", { baseId });
    expect(kicked.statusCode).toBe(200);
    // As in a pack without a wait between two alliances.
    await database.$client.query("delete from alliance_memberships where left_at is not null");
}

describe("a socket that connects", () => {
    it("reads its hello again when messages were missed meanwhile, such as of its join", async () => {
        const { quiet, leader, member, allianceId, open, connecting, hello } =
            await connectingWithHeldHello({ joined: false });

        // Only the gap tells the server of the join, which the hello it is reading doesn't know.
        await admit(quiet, leader, member, allianceId);
        await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);
        expect(await open.next(ofType("alliance"))).toMatchObject({ alliance: { id: allianceId } });
        hello.release();

        expect(await connecting.next(() => true)).toMatchObject({
            type: "hello",
            alliance: { id: allianceId },
        });
    });

    it("isn't told that it left an alliance which its hello says it is in again", async () => {
        const { other, leader, member, allianceId, open, connecting, hello } =
            await connectingWithHeldHello({ joined: true });

        await kickMember(other, leader, member);
        expect(await open.next(ofType("alliance"))).toMatchObject({ alliance: null });
        await admit(other, leader, member, allianceId);
        expect(await open.next(ofType("alliance"))).toMatchObject({ alliance: { id: allianceId } });
        hello.release();
        await connecting.next(ofType("hello"));
        // Whatever was held for it comes before this.
        await announce(other, leader, "hi");
        await connecting.next((message) => isPost(message, "hi"));

        expect(lastTold(connecting)).toMatchObject({ id: allianceId });
        expect(connecting.messages.filter(ofType("alliance"))).toEqual([]);
    });

    it("isn't told of an alliance which its hello says it left again", async () => {
        const { other, leader, member, allianceId, open, connecting, hello } =
            await connectingWithHeldHello({ joined: false });
        const relay = await startRelay();

        await admit(other, leader, member, allianceId);
        expect(await open.next(ofType("alliance"))).toMatchObject({ alliance: { id: allianceId } });
        await kickMember(other, leader, member);
        expect(await open.next(ofType("alliance"))).toMatchObject({ alliance: null });
        hello.release();
        await connecting.next(ofType("hello"));
        // Whatever was held for it comes before this.
        await relay.publish(baseTopic(member.baseId), { type: "test.heard", cursor: 1 });
        await connecting.next(ofType("test.heard"));

        expect(lastTold(connecting)).toBeNull();
        expect(connecting.messages.filter(ofType("alliance"))).toEqual([]);
    });

    it("gets its hello while background work runs and its base's alliance waits to be read", async () => {
        const server = await startServer({
            pruneIntervalMs: 50,
            databaseLimits: { lockMs: 30_000 },
        });
        const other = await startServer();
        const leader = await player(other.app);
        const joiner = await player(other.app);
        const allianceId = await alliance(other, leader);
        const waiting = await connectLive(server, joiner);

        // A maintenance step waits for the lock, and the read of the join waits for the step.
        const release = await lockTable("ended_arrivals");
        await expectLockWaiters(1);
        await admit(other, leader, joiner, allianceId);
        const { hello } = await connectLive(server, joiner);

        expect(hello.alliance).toMatchObject({ id: allianceId, feedCursor: { members: 2 } });
        expect(lastTold(waiting)).toBeNull();
        await expectLockWaiters(1);
        await release();
        expect(await waiting.next(ofType("alliance"))).toMatchObject({
            alliance: { id: allianceId },
        });
    });

    it("gets one resync after a slow hello, and the next one 3 seconds later", async () => {
        const quiet = await startServer({ live: false });
        const server = await startServer({ databaseLimits: { lockMs: 30_000 } });
        const relay = await startRelay();
        const leader = await player(server.app);
        const member = await player(server.app);
        const allianceId = await alliance(quiet, leader, member);
        const early = await connectLive(server, leader);

        // The hello reads the inbox.
        const release = await lockTable("reports");
        const late = await openLive(server, member);
        await expectLockWaiters(1);
        for (let gap = 0; gap < 2; gap += 1) {
            await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);
            await early.next(ofType("resync"));
        }
        expect(late.messages).toEqual([]);
        await release();
        await late.next(ofType("resync"));
        // One that is dropped asks for another at once.
        await relay.publish(allianceTopic(allianceId), { type: "test.rang", cursor: 1 });
        await late.next(ofType("resync"));

        expect(late.messages.map(({ type }) => type)).toEqual(["hello", "resync", "resync"]);
        // A little less, for the timers' and the network's jitter.
        expect(late.times[2] - late.times[1]).toBeGreaterThan(2900);
    });
});

/** The code of a socket whose session ended. */
const SESSION_ENDED = 4002;

describe("when sessions end", () => {
    it("takes the session's sockets off the feed, and leaves the base's other session on it", async () => {
        const config = { identityFake: true, maxSessionsPerAccount: 2 };
        const [server, other] = [await startServer(config), await startServer(config)];
        const quiet = await startServer({ live: false });
        const relay = await startRelay();
        const leader = await player(other.app);
        const phone = await player(other.app, await signIn(other.app, "player"));
        const tablet = { ...phone, ...(await signIn(other.app, "player")) };
        const allianceId = await alliance(quiet, leader, phone);
        const phoneSocket = await connectLive(server, phone);
        const tabletSockets = [
            await connectLive(server, tablet),
            await connectLive(server, tablet),
        ];
        const outsider = await player(other.app);
        const outsiderAllianceId = await alliance(quiet, outsider);
        const outsiderSocket = await connectLive(server, outsider);

        await logOut(other, phone);
        expect(await phoneSocket.closed).toBe(SESSION_ENDED);
        const posted = await act(other, leader, "POST", "/alliance/announcements", { text: "hi" });
        expect(posted.statusCode).toBe(201);
        await Promise.all(tabletSockets.map(({ next }) => next(ofType("announcement.posted"))));
        expect(phoneSocket.messages.filter(ofType("announcement.posted"))).toEqual([]);

        // Nobody follows the alliance here once the other session ended too, though one of its
        // clients never answers the close: a message of new members needs no roster.
        tabletSockets[0].pause();
        await logOut(other, tablet);
        expect(await tabletSockets[1].closed).toBe(SESSION_ENDED);
        const rosterReads = vi.spyOn(LiveService.prototype, "rosterOf");
        onTestFinished(() => vi.restoreAllMocks());
        await relay.publish(allianceTopic(allianceId), { ...rang(1), audience: 1000 });
        await relay.publish(allianceTopic(outsiderAllianceId), { ...rang(1), audience: 1 });
        await outsiderSocket.next(ofType("test.rang"));

        expect(rosterReads.mock.calls).toEqual([[outsiderAllianceId]]);
    });

    it("stops the retries of its base's alliance", async () => {
        const server = await startServer({ databaseLimits: { lockMs: 300 } });
        const other = await startServer();
        const leader = await player(other.app);
        const ending = await player(other.app);
        const stays = await player(other.app);
        const allianceId = await alliance(other, leader);
        const endingSocket = await connectLive(server, ending);
        // Its client never answers the close.
        const silentSocket = await connectLive(server, ending);
        const staysSocket = await connectLive(server, stays);
        const reads = vi.spyOn(LiveService.prototype, "allianceFeedOf");
        onTestFinished(() => vi.restoreAllMocks());
        const readsOf = (who: Player) =>
            reads.mock.calls.filter(([baseId]) => baseId === who.baseId).length;

        await lockTable("alliance_announcements");
        await admit(other, leader, ending, allianceId);
        await admit(other, leader, stays, allianceId);
        await endingSocket.next(ofType("resync"));
        silentSocket.pause();
        await logOut(other, ending);

        expect(await endingSocket.closed).toBe(SESSION_ENDED);
        // Its last retry would have come before that of the base that joined after it.
        expect(await staysSocket.closed).toBe(1013);
        expect(readsOf(stays)).toBe(4);
        expect(readsOf(ending)).toBeLessThan(4);
    });

    it.each(["sessions", "alliance_memberships"])(
        "checks the sessions and reads the alliances after one gap, also while %s can't be read",
        async (locked) => {
            // Both a logout and a join that this server hears nothing of.
            const quiet = await startServer({ live: false });
            const server = await startServer({ databaseLimits: { lockMs: 300 } });
            const leader = await player(quiet.app);
            const ending = await player(quiet.app);
            const joiner = await player(quiet.app);
            const allianceId = await alliance(quiet, leader, ending);
            const endingSocket = await connectLive(server, ending);
            const joinerSocket = await connectLive(server, joiner);
            let closed = false;
            void endingSocket.closed.then(() => (closed = true));
            await logOut(quiet, ending);
            await admit(quiet, leader, joiner, allianceId);

            const release = await lockTable(locked);
            await terminateSessions(
                database,
                `application_name = '${LIVE_RELAY_APPLICATION_NAME}'`
            );
            const follows = async () =>
                expect(await joinerSocket.next(ofType("alliance"))).toMatchObject({
                    alliance: { id: allianceId, feedCursor: { members: 3 } },
                });
            // The one that can be read doesn't wait for the other to work.
            if (locked === "sessions") {
                await follows();
                expect(closed).toBe(false);
                await release();
                expect(await endingSocket.closed).toBe(SESSION_ENDED);
            } else {
                expect(await endingSocket.closed).toBe(SESSION_ENDED);
                expect(joinerSocket.messages.filter(ofType("alliance"))).toEqual([]);
                await release();
                await follows();
            }
        }
    );
});

it("ends its reads without a word once its pack is outdated", async () => {
    const log: Array<{ msg?: string }> = [];
    const server = await startServer({
        packActiveCheckMs: 20,
        databaseLimits: { lockMs: 30_000 },
        logger: serverLogger({ write: (line: string) => void log.push(JSON.parse(line)) }),
    });
    const quiet = await startServer({ live: false });
    const relay = await startRelay();
    const players = [await player(server.app), await player(server.app), await player(server.app)];
    const allianceIds = [];
    for (const leader of players) {
        allianceIds.push(await alliance(quiet, leader));
    }
    const sockets = [];
    for (const leader of players) {
        sockets.push(await connectLive(server, leader));
    }
    const rosterReads = vi.spyOn(LiveService.prototype, "rosterOf");
    onTestFinished(() => vi.restoreAllMocks());
    const release = await lockTable("alliance_memberships");
    for (const allianceId of allianceIds) {
        await relay.publish(allianceTopic(allianceId), { ...rang(1), audience: 1 });
    }
    // One roster is being read, the others wait for it, and so does what comes after a gap.
    await database.$client.query(`select pg_notify($1, '{"missed":true}')`, [LIVE_CHANNEL]);
    await sockets[0].next(ofType("resync"));
    // And a connect whose read fails once its socket has closed.
    const connectRead = Promise.withResolvers<never>();
    const connectReads = vi.spyOn(LiveService.prototype, "alliancesOf");
    connectReads.mockReturnValueOnce(connectRead.promise);
    const connecting = await openLive(server, players[0]);
    await vi.waitUntil(() => connectReads.mock.calls.length === 1, WAIT);
    await expectLockWaiters(1);

    const newPack = await copyFixturePack();
    onTestFinished(() => rm(newPack, { recursive: true, force: true }));
    const current = await startServer({ contentPackDir: newPack });
    const closed = [...sockets, connecting].map((socket) => socket.closed);
    expect(await Promise.all(closed)).toEqual([1012, 1012, 1012, 1012]);
    connectRead.reject(new Error("unreadable"));
    await release();
    await expectLockWaiters(0);
    // Messages that still come reach nobody.
    await relay.publish(allianceTopic(allianceIds[0]), { ...rang(2), audience: 1000 });
    await server.app.close();

    expect(rosterReads).toHaveBeenCalledTimes(1);
    const words = log.map(({ msg }) => msg ?? "").filter((msg) => /alliance|hello/.test(msg));
    expect(words).toEqual([]);
    // Its clients go on with the new server.
    expect((await connectLive(current, players[0])).hello.alliance).toMatchObject({
        id: allianceIds[0],
    });
});

it("stops after the read in progress, without those that wait for their turn", async () => {
    const server = await startServer({ databaseLimits: { lockMs: 30_000 } });
    const quiet = await startServer({ live: false });
    const relay = await startRelay();
    const sockets = [];
    const allianceIds = [];
    for (let index = 0; index < 3; index += 1) {
        const leader = await player(server.app);
        allianceIds.push(await alliance(quiet, leader));
        sockets.push(await connectLive(server, leader));
    }
    const rosterReads = vi.spyOn(LiveService.prototype, "rosterOf");
    onTestFinished(() => vi.restoreAllMocks());
    const release = await lockTable("alliance_memberships");
    for (const allianceId of allianceIds) {
        await relay.publish(allianceTopic(allianceId), { ...rang(1), audience: 1 });
        // Every server passes on what comes on one connection in order: so this one has it too.
        await relay.publish(baseTopic(sockets[0].hello.base.id), rang(1));
        await sockets[0].next(ofType("test.rang"));
    }
    await expectLockWaiters(1);

    let stopped = false;
    const closing = server.app.close().then(() => (stopped = true));
    expect(await Promise.all(sockets.map(({ closed }) => closed))).toEqual([1012, 1012, 1012]);
    // It waits for the read in progress before it closes the pool.
    await expectLockWaiters(1);
    expect(stopped).toBe(false);
    await release();
    await closing;

    expect(rosterReads).toHaveBeenCalledTimes(1);
});

function isPost(message: Message, text: string): boolean {
    return (
        "data" in message &&
        typeof message.data === "object" &&
        message.data !== null &&
        "text" in message.data &&
        message.data.text === text
    );
}
