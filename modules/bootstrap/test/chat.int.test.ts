import { rm } from "node:fs/promises";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type ChatChannelSummary,
    type ChatMessageView,
    type ChatSummary,
    type ChatThreadsPage,
} from "@4x-engine/application";
import { addSeconds, CHAT_THREADS_PAGE_SIZE, SECONDS_PER_DAY } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { untilTaken } from "./action-requests.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { connectForTest, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: ReturnType<typeof connect>;
let databaseUrl: string;

/** The connections of the pool of the server that a stuck post must not take all of. */
const CONNECTIONS = 4;

/** A message whose text starts with this waits, in its insert, while a test holds HOLD_LOCK. */
const HELD = "hold";
const HOLD_LOCK = "7, 7";
/** Every new or moved mark of what a base has read waits while a test holds this. */
const HOLD_MARKS_LOCK = "7, 8";

const files = {
    resources: [{ id: "supply", starting: 1000, defaultStorage: 10_000 }],
    buildings: [{ id: "hall", levels: [{ buildSeconds: 60 }, { buildSeconds: 60 }] }],
    base: {
        grants: { marches: 1, rename: 1 },
        allianceCooldownSeconds: 60,
        allianceRanks: [{ id: "member" }],
        allianceTag: { minLength: 2, maxLength: 4 },
        allianceBuildHelp: { secondsPerHelp: 10, maxHelpers: 10 },
    },
    profile: { avatars: [{ id: "basic", default: true }] },
};

/** A channel as the path of its routes names it. */
type Kind = "world" | "alliance" | `direct/${string}`;
type ChatSettings = { keep?: number; maxLength?: number; postIntervalSeconds?: number } & {
    requires?: object;
};

/**
 * A server of the game, on the shared database, with `chat` as its chat.json (none for null), and
 * a clock `aheadSeconds` ahead of the others. It shares the test's pool unless given its own.
 */
async function serverWith(
    chat: Partial<Record<"world" | "alliance" | "direct", ChatSettings>> | null,
    aheadSeconds = 0,
    pool: Connection["db"] = database.db
) {
    const directory = await createPack({ ...files, ...(chat ? { chat } : {}) });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => addSeconds(now, aheadSeconds) },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(pool),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        const server = withActionKeys(
            buildApi(services, {
                ...TEST_API,
                // Every player of a test comes from the same address.
                authRateLimits: { requestsPerMinute: 0, newAccountsPerHour: 0 },
                adminToken: "admin",
                maintenanceToken: "maintenance",
            })
        );
        onTestFinished(() => server.close());
        return server;
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
}

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    database = connect(databaseUrl);
    await runMigrations(database.db);
    await openFirstWorld(database.db, now);
    await database.db.execute(`
        create function hold_chat() returns trigger language plpgsql as $$ begin
            if new.text like '${HELD}%' then perform pg_advisory_xact_lock_shared(${HOLD_LOCK}); end if;
            return new;
        end $$;
        create trigger hold_chat before insert on chat_messages
            for each row execute function hold_chat();
        create function hold_mark() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(${HOLD_MARKS_LOCK});
            return new;
        end $$;
        create trigger hold_mark before insert or update on chat_reads
            for each row execute function hold_mark();
    `);
});

afterAll(async () => {
    await database?.close();
    await postgres?.stop();
});

async function foundPlayer(server: FastifyInstance) {
    const { headers } = await createAccount(server);
    const founded = await server.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const { id } = founded.json<{ id: string }>();

    return {
        id,
        headers,
        /** Reads the base's `kind` channel, through `on` if given. */
        read: (kind: Kind, after?: number, on = server) =>
            on.inject({
                method: "GET",
                url: `/bases/${id}/chat/${kind}/messages${after === undefined ? "" : `?after=${after}`}`,
                headers,
            }),
        /** Reads a page of the base's direct threads. */
        threads: (after?: string | null, on = server) =>
            on.inject({
                method: "GET",
                url: `/bases/${id}/chat/direct`,
                ...(after ? { query: { after } } : {}),
                headers,
            }),
        post: (
            kind: Kind,
            text: unknown,
            { on = server, key }: { on?: FastifyInstance; key?: string } = {}
        ) =>
            on.inject({
                method: "POST",
                url: `/bases/${id}/chat/${kind}/messages`,
                headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) },
                payload: { text },
            }),
        summary: (on = server) => on.inject({ method: "GET", url: `/bases/${id}/chat`, headers }),
        /** Marks what the base has read; with 0 it only asks how many are unread. */
        mark: (kind: Kind, seq: unknown = 0, on = server) =>
            on.inject({
                method: "POST",
                url: `/bases/${id}/chat/${kind}/read`,
                headers,
                payload: { seq },
            }),
        alliance: (path: string, payload?: object, on = server) =>
            on.inject({
                method: "POST",
                url: `/bases/${id}/alliance${path}`,
                headers,
                ...(payload ? { payload } : {}),
            }),
    };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;

let tagCount = 0;

/** An alliance led by `leader`, with `members` admitted; returns its id and tag. */
async function allianceOf(leader: Player, ...members: Array<Player>) {
    const tag = `T${(++tagCount).toString(36).toUpperCase()}`;
    const created = await leader.alliance("", {
        name: `A ${crypto.randomUUID().slice(0, 8)}`,
        tag,
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    for (const member of members) {
        expect((await member.alliance("/request", { allianceId: id })).statusCode).toBe(200);
        expect((await leader.alliance("/approve", { baseId: member.id })).statusCode).toBe(200);
    }
    return { id, tag };
}

/** Opens the next world: bases founded from now on are founded there, in a channel of their own. */
async function openWorld(server: FastifyInstance) {
    const opened = await server.inject({
        method: "POST",
        url: "/admin/worlds",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
    });
    expect(opened.statusCode).toBe(201);
}

type Page = {
    channel: ChatMessageView["channel"];
    messages: Array<ChatMessageView>;
    next: number;
    lastSeq: number;
};

async function page(response: Promise<LightMyRequestResponse>): Promise<Page> {
    const read = await response;
    expect(read.statusCode, read.body).toBe(200);
    return read.json<Page>();
}

/** The direct thread with `other`, as the routes name it. */
const threadWith = (other: Pick<Player, "id">) => `direct/${other.id}` as const;
/** The bases of the players in the order of their ids. */
const byId = (...players: Array<Player>) =>
    players.toSorted((left, right) => (left.id < right.id ? -1 : 1));
const directKey = (...pair: [Player, Player]) =>
    `direct:${byId(...pair)
        .map(({ id }) => id)
        .join(":")}`;

const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);
const channelOf = (allianceId: string) => ({ kind: "alliance", allianceId });
const texts = ({ messages }: Page) => messages.map(({ text }) => text);
const seqs = ({ messages }: Page) => messages.map(({ seq }) => seq);

async function threadsOf(response: Promise<LightMyRequestResponse>): Promise<ChatThreadsPage> {
    const read = await response;
    expect(read.statusCode, read.body).toBe(200);
    return read.json<ChatThreadsPage>();
}

async function posted(response: Promise<LightMyRequestResponse>): Promise<ChatMessageView> {
    const post = await response;
    expect(post.statusCode, post.body).toBe(201);
    return post.json<ChatMessageView>();
}

async function refused(response: Promise<LightMyRequestResponse>, status: number, error: string) {
    const answer = await response;
    expect({ status: answer.statusCode, error: answer.json().error }).toEqual({ status, error });
}

/** The seqs the database holds for the channel, whoever may read them. */
async function storedSeqs(key: string): Promise<Array<number>> {
    const { rows } = await database.db.execute<{ seq: string }>(
        `select seq from chat_messages where channel_key = '${key}' order by seq`
    );
    return rows.map(({ seq }) => Number(seq));
}

async function channelRows(key: string): Promise<number> {
    const { rows } = await database.db.execute<{ count: string }>(`
        select (select count(*) from chat_channels where key = '${key}')
            + (select count(*) from chat_messages where channel_key = '${key}')
            + (select count(*) from chat_posters where channel_key = '${key}')
            + (select count(*) from chat_reads where channel_key = '${key}') as count
    `);
    return Number(rows[0].count);
}

async function worldKey(player: Player): Promise<string> {
    const { rows } = await database.db.execute<{ world: string }>(
        `select home_world_id as world from bases where id = '${player.id}'`
    );
    return `world:${rows[0].world}`;
}

/**
 * Starts a transaction of the test's own that runs `statement` and holds what it locks until
 * `release`, which rolls it back.
 */
async function hold(statement: string): Promise<{ release: () => Promise<void> }> {
    const client: PoolClient = await database.db.$client.connect();
    await client.query("begin");
    await client.query(statement);
    return {
        async release() {
            await client.query("rollback");
            client.release();
        },
    };
}

/** Makes posts whose text starts with HELD wait in their insert, holding their locks. */
const holdPosts = () => hold(`select pg_advisory_xact_lock(${HOLD_LOCK})`);

/** Makes marks wait as they are written, holding their locks. */
const holdMarks = () => hold(`select pg_advisory_xact_lock(${HOLD_MARKS_LOCK})`);

/** Makes what ends the base's membership wait there, with the bases it needs locked. */
const holdMembership = ({ id }: Player) =>
    hold(`select id from alliance_memberships where base_id = '${id}' for update`);

/** How many sessions wait for a lock in a statement that matches `query`. */
async function countWaiting(query: string): Promise<number> {
    const { rows } = await database.db.execute<{ count: number }>(`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
        and query ilike '${query}'
    `);
    return rows[0].count;
}

/** Waits until `count` sessions wait for a lock in a statement that matches `query`. */
async function expectWaiting(query: string, count: number) {
    await expect.poll(() => countWaiting(query), WAIT).toBe(count);
}

/**
 * Posts as a client does: sent again with the same key while the answer is SERVER_BUSY. For tests
 * that make a post wait for its base, which it does for a second at most: a slow machine may need
 * longer to get everything in line. A post still refused after WAIT's time returns the refusal.
 * Not for tests that look for a deadlock: a post's short wait can end one before Postgres finds
 * it, and that is SERVER_BUSY too.
 */
function postUntilTaken(player: Player, kind: Kind, text: string, on?: FastifyInstance) {
    const key = crypto.randomUUID();
    return untilTaken(() => player.post(kind, text, { on, key }));
}

const WAITING_FOR_HOLD = 'insert into "chat_messages"%';
const WAITING_FOR_FIRST_MARK = 'insert into "chat_reads"%';
const WAITING_FOR_MARK = 'update "chat_reads"%';
const WAITING_FOR_CHANNEL = 'insert into "chat_channels"%';
const WAITING_FOR_BASE_POST = '%from "bases"%for no key update';
const WAITING_FOR_BASE_UPDATE = '%from "bases"%for update';
const WAITING_FOR_MEMBERSHIP = 'update "alliance_memberships"%';

describe("chat.json", () => {
    it("answers NOT_ENABLED for each kind a pack doesn't open, and keeps the messages", async () => {
        const open = await serverWith({ world: {}, alliance: {} });
        const player = await foundPlayer(open);
        await allianceOf(player);
        await posted(player.post("world", "Before the update"));
        await posted(player.post("alliance", "Before the update"));

        const closed = await serverWith(null);
        const worldOnly = await serverWith({ world: {} });
        for (const [server, kind] of [
            [closed, "world"],
            [closed, "alliance"],
            [worldOnly, "alliance"],
            [closed, threadWith(player)],
            [worldOnly, threadWith(player)],
        ] as const) {
            await refused(player.read(kind, undefined, server), 409, "NOT_ENABLED");
            await refused(player.post(kind, "Hello", { on: server }), 409, "NOT_ENABLED");
        }
        await refused(player.threads(null, worldOnly), 409, "NOT_ENABLED");

        expect(texts(await page(player.read("world", undefined, worldOnly)))).toContain(
            "Before the update"
        );
        expect(texts(await page(player.read("alliance")))).toEqual(["Before the update"]);
    });
});

describe("world chat", () => {
    it("is one channel per home world, read and posted by its bases only", async () => {
        const server = await serverWith({ world: {} });
        await openWorld(server);
        const [first, second] = [await foundPlayer(server), await foundPlayer(server)];
        await openWorld(server);
        const elsewhere = await foundPlayer(server);

        const message = await posted(first.post("world", "  Hello, world  "));
        const channel = { kind: "world", worldId: (await worldKey(first)).slice("world:".length) };
        expect(message).toEqual({
            id: expect.any(String),
            channel,
            seq: 1,
            kind: "text",
            authorBaseId: first.id,
            author: { name: expect.any(String), avatar: "basic", frame: null, allianceTag: null },
            text: "Hello, world",
            postedAt: now.toISOString(),
        });
        await posted(second.post("world", "Hi"));

        expect(await page(second.read("world"))).toEqual({
            channel,
            messages: [message, expect.objectContaining({ seq: 2, text: "Hi" })],
            next: 2,
            lastSeq: 2,
        });
        expect(await page(elsewhere.read("world"))).toEqual({
            channel: { kind: "world", worldId: (await worldKey(elsewhere)).slice("world:".length) },
            messages: [],
            next: 0,
            lastSeq: 0,
        });
        expect((await posted(elsewhere.post("world", "Over here"))).seq).toBe(1);
        expect(seqs(await page(first.read("world")))).toEqual([1, 2]);
    });

    it("keeps a base in its home world's channel while it stands on another world's map", async () => {
        const server = await serverWith({ world: {} });
        await openWorld(server);
        const visitor = await foundPlayer(server);
        await openWorld(server);
        const host = await foundPlayer(server);
        const [home, away] = [await worldKey(visitor), await worldKey(host)];
        await database.db.execute(`
            update bases set map_world_id = '${away.slice("world:".length)}', x = 1000, y = 1000
            where id = '${visitor.id}'
        `);

        const message = await posted(visitor.post("world", "Still home"));
        expect(message.channel).toEqual({ kind: "world", worldId: home.slice("world:".length) });
        expect(texts(await page(visitor.read("world")))).toEqual(["Still home"]);
        expect(await storedSeqs(home)).toEqual([1]);
        expect(await page(host.read("world"))).toMatchObject({ messages: [], lastSeq: 0 });
    });

    it("lets only the owner read and post", async () => {
        const server = await serverWith({ world: {}, alliance: {} });
        const [owner, other] = [await foundPlayer(server), await foundPlayer(server)];
        await allianceOf(owner);
        const unknown = { ...other, id: crypto.randomUUID() };

        for (const kind of ["world", "alliance"] as const) {
            for (const stranger of [{ ...owner, headers: other.headers }, unknown]) {
                const asStranger = await foundPlayerLike(stranger);
                await refused(asStranger.read(kind), 404, "NOT_FOUND");
                await refused(asStranger.post(kind, "Mine now"), 404, "NOT_FOUND");
            }
            const anonymous = await foundPlayerLike({ ...owner, headers: {} });
            expect((await anonymous.read(kind)).statusCode).toBe(401);
            expect((await anonymous.post(kind, "Hello")).statusCode).toBe(401);
        }
        expect((await page(owner.read("alliance"))).lastSeq).toBe(0);

        /** The routes of `player.id`, sent with `player.headers`. */
        async function foundPlayerLike(player: Pick<Player, "id" | "headers">) {
            return {
                read: (kind: Kind) =>
                    server.inject({
                        method: "GET",
                        url: `/bases/${player.id}/chat/${kind}/messages`,
                        headers: player.headers,
                    }),
                post: (kind: Kind, text: string) =>
                    server.inject({
                        method: "POST",
                        url: `/bases/${player.id}/chat/${kind}/messages`,
                        headers: { ...player.headers, "idempotency-key": crypto.randomUUID() },
                        payload: { text },
                    }),
            };
        }
    });
});

describe("text", () => {
    it("counts code points, and refuses blank, invisible, NUL, half pairs and too long", async () => {
        const server = await serverWith({ world: { maxLength: 5, postIntervalSeconds: 0 } });
        await openWorld(server);
        const player = await foundPlayer(server);

        // Five emoji are ten UTF-16 code units, but five code points.
        expect((await posted(player.post("world", "😀😀😀😀😀"))).text).toBe("😀😀😀😀😀");
        expect((await posted(player.post("world", " 12345 \n"))).text).toBe("12345");
        expect((await posted(player.post("world", "a\u200bb"))).text).toBe("a\u200bb");

        for (const text of [
            "",
            "   ",
            "\n\t",
            "\u200b\u200d\u3164\ufeff\u2060",
            "a\0",
            "\ud83d",
            "a\udc00",
        ]) {
            await refused(player.post("world", text), 400, "INVALID_CHAT_TEXT");
        }
        for (const text of ["😀😀😀😀😀😀", "123456", "x".repeat(1_000_000)]) {
            await refused(player.post("world", text), 400, "CHAT_TEXT_TOO_LONG");
        }
        expect((await player.post("world", 5)).statusCode).toBe(400);

        expect((await page(player.read("world"))).lastSeq).toBe(3);
    });
});

describe("a body the server can't read", () => {
    it("gets the status Fastify gives it, not INTERNAL", async () => {
        const server = await serverWith({ world: {} });
        const player = await foundPlayer(server);
        const send = (payload: string, contentType = "application/json") =>
            server.inject({
                method: "POST",
                url: `/bases/${player.id}/chat/world/messages`,
                headers: {
                    ...player.headers,
                    "content-type": contentType,
                    "idempotency-key": crypto.randomUUID(),
                },
                payload,
            });

        for (const [answer, status, error] of [
            [
                await send(JSON.stringify({ text: "x".repeat(1_048_576) })),
                413,
                "REQUEST_ENTITY_TOO_LARGE",
            ],
            [await send('{ "text": '), 400, "BAD_REQUEST"],
            [await send("<text/>", "application/xml"), 415, "UNSUPPORTED_MEDIA_TYPE"],
        ] as const) {
            expect({ status: answer.statusCode, error: answer.json().error }).toEqual({
                status,
                error,
            });
        }
    });
});

describe("posting as an action", () => {
    it("answers a repeat with the first answer and posts nothing, also once it is trimmed", async () => {
        const server = await serverWith({ world: { keep: 1 } });
        await openWorld(server);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const key = crypto.randomUUID();

        const first = await player.post("world", "Once", { key });
        expect(first.statusCode).toBe(201);
        await posted(other.post("world", "Trims it"));
        const repeat = await player.post("world", "Once", { key });

        expect(repeat.statusCode).toBe(201);
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(first.json());
        expect(await storedSeqs(await worldKey(player))).toEqual([2]);
        await refused(player.post("world", "Other text", { key }), 409, "IDEMPOTENCY_KEY_REUSED");
    });
});

describe("the posting interval", () => {
    it("holds per base and channel, also when the base's last message was trimmed", async () => {
        const server = await serverWith({ world: { keep: 1, postIntervalSeconds: 10 } });
        await openWorld(server);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];

        await posted(player.post("world", "First"));
        await posted(other.post("world", "Trims the first"));
        expect(await storedSeqs(await worldKey(player))).toEqual([2]);

        now = addSeconds(now, 9);
        const early = await player.post("world", "Too soon");
        expect(early.json()).toEqual({
            error: "CHAT_RATE_LIMITED",
            message: `until ${addSeconds(now, 1).toISOString()}`,
        });
        expect(early.statusCode).toBe(409);

        now = addSeconds(now, 1);
        expect((await posted(player.post("world", "In time"))).seq).toBe(3);
    });

    it("lets one of two posts of a base on two servers through", async () => {
        const settings = { world: { postIntervalSeconds: 10 } };
        const [one, two] = [await serverWith(settings), await serverWith(settings)];
        await openWorld(one);
        const player = await foundPlayer(one);
        await posted(player.post("world", "Makes the channel"));
        now = addSeconds(now, 10);

        const channel = await hold(
            `select * from chat_channels where key = '${await worldKey(player)}' for update`
        );
        const posts = [one, two].map((on) => postUntilTaken(player, "world", "Both at once", on));
        // One waits for the channel, the other for the base that one holds.
        await expectWaiting(WAITING_FOR_CHANNEL, 1);
        await expectWaiting(WAITING_FOR_BASE_POST, 1);
        await channel.release();

        const answers = await Promise.all(posts);
        expect(
            answers.map((answer) => answer.statusCode).toSorted((left, right) => left - right)
        ).toEqual([201, 409]);
        expect(answers.find((answer) => answer.statusCode === 409)?.json().error).toBe(
            "CHAT_RATE_LIMITED"
        );
        expect(await storedSeqs(await worldKey(player))).toEqual([1, 2]);
    });
});

describe("clocks", () => {
    it("time each post and wait on the server that takes it", async () => {
        const settings = { world: { postIntervalSeconds: 10 } };
        const [server, aheadALittle, aDayAhead] = [
            await serverWith(settings),
            await serverWith(settings, 3),
            await serverWith(settings, SECONDS_PER_DAY),
        ];
        await openWorld(server);
        const [early, other, skewed] = await Promise.all([1, 2, 3].map(() => foundPlayer(server)));

        // A clock a day ahead stamps only its own post, and holds nobody back for a day.
        const tomorrow = await posted(early.post("world", "From tomorrow", { on: aDayAhead }));
        const today = await posted(other.post("world", "From today"));
        expect(tomorrow.postedAt).toBe(addSeconds(now, SECONDS_PER_DAY).toISOString());
        expect(today.postedAt).toBe(now.toISOString());
        now = addSeconds(now, 10);
        expect((await posted(other.post("world", "Ten seconds on"))).seq).toBe(3);
        expect((await posted(early.post("world", "Back to today"))).seq).toBe(4);

        // A clock a little ahead shortens or lengthens the wait by the difference.
        await posted(skewed.post("world", "Three seconds ahead", { on: aheadALittle }));
        now = addSeconds(now, 12);
        await refused(skewed.post("world", "Too soon"), 409, "CHAT_RATE_LIMITED");
        now = addSeconds(now, 1);
        expect((await posted(skewed.post("world", "In time"))).seq).toBe(6);
    });
});

describe("no interval", () => {
    it("never holds a base back, also behind a time another server set", async () => {
        const [behind, ahead] = [
            await serverWith({ world: { postIntervalSeconds: 0 } }),
            await serverWith({ world: { postIntervalSeconds: 0 } }, 3),
        ];
        await openWorld(behind);
        const [player, other] = [await foundPlayer(behind), await foundPlayer(behind)];

        await posted(other.post("world", "From ahead", { on: ahead }));
        await posted(player.post("world", "Takes the time ahead", { on: behind }));
        expect((await posted(player.post("world", "Right after", { on: behind }))).seq).toBe(3);
    });
});

describe("requires", () => {
    it("counts levels of now without saving or locking the base for update", async () => {
        const server = await serverWith({
            world: { requires: { levels: [{ buildingId: "hall", level: 1 }] } },
        });
        await openWorld(server);
        const player = await foundPlayer(server);

        await refused(player.post("world", "Not yet"), 403, "CHAT_REQUIREMENTS_NOT_MET");
        expect((await player.read("world")).statusCode).toBe(200);
        const build = await server.inject({
            method: "POST",
            url: `/bases/${player.id}/builds`,
            headers: player.headers,
            payload: { buildingId: "hall" },
        });
        expect(build.statusCode).toBe(201);
        now = addSeconds(now, 59);
        await refused(player.post("world", "Not yet"), 403, "CHAT_REQUIREMENTS_NOT_MET");
        now = addSeconds(now, 1);

        const version = await baseVersion(player.id);
        // The lock of a report being added: a post that took the base for update would wait here.
        const adding = await hold(`select id from bases where id = '${player.id}' for key share`);
        try {
            expect((await posted(player.post("world", "Built"))).text).toBe("Built");
        } finally {
            await adding.release();
        }
        expect(await baseVersion(player.id)).toBe(version);
    });
});

async function baseVersion(id: string): Promise<number> {
    const { rows } = await database.db.execute<{ version: number }>(
        `select version from bases where id = '${id}'`
    );
    return rows[0].version;
}

describe("reading", () => {
    it("pages forward by seq, from what is kept, and never past the newest", async () => {
        const server = await serverWith({ world: { keep: 60, postIntervalSeconds: 0 } });
        await openWorld(server);
        const player = await foundPlayer(server);
        for (let index = 1; index <= 65; index += 1) {
            await posted(player.post("world", `Message ${index}`));
        }

        // Without `after`: the newest page.
        const newest = await page(player.read("world"));
        expect({ ...newest, messages: seqs(newest) }).toMatchObject({
            messages: range(16, 65),
            next: 65,
            lastSeq: 65,
        });
        // An `after` older than the oldest kept starts there.
        const oldest = await page(player.read("world", 0));
        expect({ ...oldest, messages: seqs(oldest) }).toMatchObject({
            messages: range(6, 55),
            next: 55,
            lastSeq: 65,
        });
        expect(seqs(await page(player.read("world", oldest.next)))).toEqual(range(56, 65));
        expect(seqs(await page(player.read("world", 30)))).toEqual(range(31, 65).slice(0, 50));
        // Nothing new: the same cursor back. One past the newest: the newest.
        for (const [after, next] of [
            [65, 65],
            [66, 65],
            [1_000_000, 65],
        ]) {
            expect(await page(player.read("world", after))).toMatchObject({
                messages: [],
                next,
                lastSeq: 65,
            });
        }
        for (const after of ["-1", "1.5", "x", "", "9007199254740993"]) {
            const read = await server.inject({
                method: "GET",
                url: `/bases/${player.id}/chat/world/messages?after=${after}`,
                headers: player.headers,
            });
            expect(read.statusCode).toBe(400);
        }
    });

    it("never skips a message: a seq is given out under the channel's lock until commit", async () => {
        const [one, two] = [await serverWith({ world: {} }), await serverWith({ world: {} })];
        await openWorld(one);
        const [first, second, reader] = [
            await foundPlayer(one),
            await foundPlayer(one),
            await foundPlayer(one),
        ];
        await posted(reader.post("world", "Makes the channel"));

        const held = await holdPosts();
        const slow = first.post("world", `${HELD} one`, { on: one });
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const fast = second.post("world", "Two", { on: two });
        await expectWaiting(WAITING_FOR_CHANNEL, 1);
        // The second can't commit seq 3 while seq 2 isn't committed, so this read misses nothing.
        expect(await page(reader.read("world", 1))).toMatchObject({
            messages: [],
            next: 1,
            lastSeq: 1,
        });
        await held.release();

        expect((await posted(slow)).seq).toBe(2);
        expect((await posted(fast)).seq).toBe(3);
        expect(texts(await page(reader.read("world", 1)))).toEqual([`${HELD} one`, "Two"]);
    });

    it("makes the channel's row once when two first posts come at once", async () => {
        const [one, two] = [await serverWith({ world: {} }), await serverWith({ world: {} })];
        await openWorld(one);
        const [first, second] = [await foundPlayer(one), await foundPlayer(one)];

        const held = await holdPosts();
        const slow = first.post("world", `${HELD} first`, { on: one });
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const fast = second.post("world", "Also first", { on: two });
        await expectWaiting(WAITING_FOR_CHANNEL, 1);
        await held.release();

        expect([(await posted(slow)).seq, (await posted(fast)).seq]).toEqual([1, 2]);
        expect(await storedSeqs(await worldKey(first))).toEqual([1, 2]);
    });
});

describe("trimming", () => {
    it("keeps the newest `keep` and never gives a seq out again", async () => {
        const server = await serverWith({ world: { keep: 3, postIntervalSeconds: 0 } });
        await openWorld(server);
        const player = await foundPlayer(server);
        const key = await worldKey(player);
        for (let index = 1; index <= 5; index += 1) {
            await posted(player.post("world", `Message ${index}`));
        }
        expect(await storedSeqs(key)).toEqual([3, 4, 5]);

        // A pack update lowers keep: reads show the newest at once, the next post trims.
        const lowered = await serverWith({ world: { keep: 1, postIntervalSeconds: 0 } });
        expect(seqs(await page(player.read("world", 0, lowered)))).toEqual([5]);
        expect((await posted(player.post("world", "After", { on: lowered }))).seq).toBe(6);
        expect(await storedSeqs(key)).toEqual([6]);

        // Even with every message gone, the channel counts on.
        await database.db.execute(`delete from chat_messages where channel_key = '${key}'`);
        expect((await posted(player.post("world", "Again", { on: lowered }))).seq).toBe(7);
        expect(await storedSeqs(key)).toEqual([7]);
    });
});

describe("alliance chat", () => {
    it("is read and posted by the members of the moment, who see the whole history", async () => {
        const server = await serverWith({ alliance: {} });
        const [leader, member, outsider, otherLeader] = await Promise.all(
            [1, 2, 3, 4].map(() => foundPlayer(server))
        );
        const { id, tag } = await allianceOf(leader, member);
        const other = await allianceOf(otherLeader);

        const message = await posted(leader.post("alliance", "Members only"));
        expect(message.author.allianceTag).toBe(tag);
        await refused(outsider.read("alliance"), 409, "NOT_IN_ALLIANCE");
        await refused(outsider.post("alliance", "Let me in"), 409, "NOT_IN_ALLIANCE");
        expect(await page(otherLeader.read("alliance"))).toEqual({
            channel: { kind: "alliance", allianceId: other.id },
            messages: [],
            next: 0,
            lastSeq: 0,
        });
        expect(await page(member.read("alliance"))).toEqual({
            channel: { kind: "alliance", allianceId: id },
            messages: [message],
            next: 1,
            lastSeq: 1,
        });

        expect((await member.alliance("/leave")).statusCode).toBe(200);
        await refused(member.read("alliance"), 409, "NOT_IN_ALLIANCE");
        await refused(member.post("alliance", "Still here?"), 409, "NOT_IN_ALLIANCE");

        // A member who joins later reads what was said before.
        expect(texts(await page(await joined(leader, outsider)))).toEqual(["Members only"]);

        async function joined(by: Player, joiner: Player) {
            const allianceId = (
                await server.inject({
                    method: "GET",
                    url: `/bases/${by.id}/alliance`,
                    headers: by.headers,
                })
            ).json().alliance.id;
            expect((await joiner.alliance("/request", { allianceId })).statusCode).toBe(200);
            expect((await by.alliance("/approve", { baseId: joiner.id })).statusCode).toBe(200);
            return joiner.read("alliance");
        }
    });

    it("names the channel, so a base that changes alliance starts its reading again", async () => {
        const server = await serverWith({ alliance: { postIntervalSeconds: 0 } });
        const [mover, first, second, third] = await Promise.all(
            [1, 2, 3, 4].map(() => foundPlayer(server))
        );
        const alliances = [await allianceOf(first, mover), await allianceOf(second)];
        alliances.push(await allianceOf(third));
        for (const [leader, count] of [
            [first, 5],
            [second, 8],
            [third, 3],
        ] as const) {
            for (let index = 1; index <= count; index += 1) {
                await posted(leader.post("alliance", `Message ${index}`));
            }
        }

        let read = await page(mover.read("alliance"));
        expect(read).toMatchObject({ channel: channelOf(alliances[0].id), next: 5 });
        for (const [leader, alliance, count] of [
            [second, alliances[1], 8],
            [third, alliances[2], 3],
        ] as const) {
            expect((await mover.alliance("/leave")).statusCode).toBe(200);
            now = addSeconds(now, 60);
            expect((await mover.alliance("/request", { allianceId: alliance.id })).statusCode).toBe(
                200
            );
            expect((await leader.alliance("/approve", { baseId: mover.id })).statusCode).toBe(200);

            // Carried over, the cursor would skip or misplace messages; the channel says so.
            const carried = await page(mover.read("alliance", read.next));
            expect(carried.channel).toEqual(channelOf(alliance.id));
            expect(carried.channel).not.toEqual(read.channel);
            read = await page(mover.read("alliance"));
            expect({ channel: read.channel, seqs: seqs(read) }).toEqual({
                channel: channelOf(alliance.id),
                seqs: range(1, count),
            });
        }
        expect((await posted(mover.post("alliance", "Hello"))).channel).toEqual(
            channelOf(alliances[2].id)
        );
    });

    it("keeps each member's name and tag as they posted it", async () => {
        const server = await serverWith({
            world: { postIntervalSeconds: 0 },
            alliance: { postIntervalSeconds: 0 },
        });
        await openWorld(server);
        const player = await foundPlayer(server);
        const { tag } = await allianceOf(player);
        const before = await posted(player.post("alliance", "Before"));
        await posted(player.post("world", "Before"));

        const renamed = await server.inject({
            method: "PATCH",
            url: `/bases/${player.id}/profile`,
            headers: player.headers,
            payload: { name: "Renamed Base" },
        });
        expect(renamed.statusCode, renamed.body).toBe(200);
        expect((await player.alliance("/leave")).statusCode).toBe(200);
        const after = await posted(player.post("world", "After"));

        expect(after.author).toEqual({ ...before.author, name: "Renamed Base", allianceTag: null });
        const world = await page(player.read("world"));
        expect(world.messages.map(({ author, authorBaseId }) => [author, authorBaseId])).toEqual([
            [{ ...before.author, allianceTag: tag }, player.id],
            [after.author, player.id],
        ]);
        expect(before.author.name).not.toBe("Renamed Base");
    });

    it("lets whoever commits first win when a kick and a post race", async () => {
        const server = await serverWith({ alliance: {} });
        const [leader, member] = [await foundPlayer(server), await foundPlayer(server)];
        const { id } = await allianceOf(leader, member);
        const key = `alliance:${id}`;

        // The post first: the kick waits for it, and the message stays.
        const held = await holdPosts();
        const post = member.post("alliance", `${HELD} before the kick`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const kick = leader.alliance("/kick", { baseId: member.id });
        await expectWaiting(WAITING_FOR_BASE_UPDATE, 1);
        await held.release();
        expect((await posted(post)).seq).toBe(1);
        expect((await kick).statusCode).toBe(200);
        await refused(member.read("alliance"), 409, "NOT_IN_ALLIANCE");

        // The kick first, just before it saves: the post waits for its base, then finds it outside.
        const [again] = [await foundPlayer(server)];
        expect((await again.alliance("/request", { allianceId: id })).statusCode).toBe(200);
        expect((await leader.alliance("/approve", { baseId: again.id })).statusCode).toBe(200);
        const membership = await holdMembership(again);
        const secondKick = leader.alliance("/kick", { baseId: again.id });
        await expectWaiting(WAITING_FOR_MEMBERSHIP, 1);
        const late = postUntilTaken(again, "alliance", "After the kick");
        await expectWaiting(WAITING_FOR_BASE_POST, 1);
        await membership.release();
        expect((await secondKick).statusCode).toBe(200);
        await refused(late, 409, "NOT_IN_ALLIANCE");
        await refused(again.read("alliance"), 409, "NOT_IN_ALLIANCE");
        expect(await storedSeqs(key)).toEqual([1]);

        // A read that found the alliance before the kick checks membership again with the seq.
        const lastSeqFor = (baseId: string) =>
            new PgUnitOfWork(database.db).run(({ chat }) =>
                chat.findLastSeq(key, { baseId, allianceId: id })
            );
        expect(await lastSeqFor(again.id)).toBeNull();
        expect(await lastSeqFor(leader.id)).toBe(1);
    });

    it("goes with its alliance, also when a post waits for the lock", async () => {
        const server = await serverWith({ alliance: { postIntervalSeconds: 0 } });
        const [leader, member] = [await foundPlayer(server), await foundPlayer(server)];
        const { id } = await allianceOf(leader, member);
        const key = `alliance:${id}`;
        await posted(member.post("alliance", "Hello"));

        // A post in progress: the disband waits for it, then takes its message too.
        const held = await holdPosts();
        const post = member.post("alliance", `${HELD} last words`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const disband = leader.alliance("/disband");
        await expectWaiting(WAITING_FOR_BASE_UPDATE, 1);
        await held.release();
        expect((await posted(post)).seq).toBe(2);
        expect((await disband).statusCode).toBe(200);
        expect(await channelRows(key)).toBe(0);

        // A post that waits for the disband finds no alliance, and leaves nothing behind.
        now = addSeconds(now, 60);
        const next = await allianceOf(leader, member);
        await posted(member.post("alliance", "New alliance"));
        const membership = await holdMembership(member);
        const secondDisband = leader.alliance("/disband");
        await expectWaiting(WAITING_FOR_MEMBERSHIP, 1);
        const late = postUntilTaken(member, "alliance", "Too late");
        await expectWaiting(WAITING_FOR_BASE_POST, 1);
        await membership.release();
        expect((await secondDisband).statusCode).toBe(200);
        await refused(late, 409, "NOT_IN_ALLIANCE");
        expect(await channelRows(`alliance:${next.id}`)).toBe(0);

        // A new alliance starts a channel of its own.
        now = addSeconds(now, 60);
        const third = await allianceOf(leader);
        expect(await page(leader.read("alliance"))).toEqual({
            channel: { kind: "alliance", allianceId: third.id },
            messages: [],
            next: 0,
            lastSeq: 0,
        });
    });
});

/** An alliance of three, in the order of their ids. */
async function threeMembers(server: FastifyInstance) {
    await openWorld(server);
    const players = byId(
        await foundPlayer(server),
        await foundPlayer(server),
        await foundPlayer(server)
    );
    const { id } = await allianceOf(players[0], players[1], players[2]);
    return { players, key: `alliance:${id}` };
}

/** Makes the deletion of the player's account due, and starts the maintenance that does it. */
async function deleteAccount(server: FastifyInstance, { id }: Player) {
    await database.db.execute(`
        update accounts set deletion_requested_at = '2025-01-01', deletes_at = '2025-01-02'
        where id = (select account_id from bases where id = '${id}')
    `);
    const pass = server.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    return {
        // Not the answer: the steps after the deletions each wait for the posts in progress.
        async done() {
            await expect
                .poll(async () => {
                    const { rows } = await database.db.execute(`
                        select 1 from accounts where deleted_at is not null
                            and id = (select account_id from bases where id = '${id}')
                    `);
                    return rows.length;
                }, WAIT)
                .toBe(1);
        },
        pass,
    };
}

describe("what posts can't hold up", () => {
    const settings = { alliance: { postIntervalSeconds: 0 }, world: { postIntervalSeconds: 0 } };

    /** Each starts the work on `member` and gives what waits until it is done. */
    const removals = {
        kick: async (_: FastifyInstance, leader: Player, member: Player) => {
            const kick = leader.alliance("/kick", { baseId: member.id });
            return { done: async () => expect((await kick).statusCode).toBe(200), pass: kick };
        },
        leave: async (_: FastifyInstance, _leader: Player, member: Player) => {
            const leave = member.alliance("/leave");
            return { done: async () => expect((await leave).statusCode).toBe(200), pass: leave };
        },
        deletion: (server: FastifyInstance, _: Player, member: Player) =>
            deleteAccount(server, member),
    };
    const kinds = ["kick", "leave", "deletion"] as const;

    it.each(kinds)("a %s, while posts of other members are in progress", async (kind) => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, member, other] = players;

        const held = await holdPosts();
        const post = other.post("alliance", `${HELD} in progress`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        // It is done while the post still holds all of its locks.
        const removal = await removals[kind](server, leader, member);
        await removal.done();
        const read = member.read("alliance");
        if (kind === "deletion") {
            await refused(read, 401, "UNAUTHORIZED");
        } else {
            await refused(read, 409, "NOT_IN_ALLIANCE");
        }

        await held.release();
        expect((await posted(post)).seq).toBe(1);
        await removal.pass;
        expect(await storedSeqs(key)).toEqual([1]);
    });

    it.each(kinds)("a %s, while the member's own posts keep coming", async (kind) => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, member] = players;

        const held = await holdPosts();
        const post = member.post("alliance", `${HELD} in progress`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const removal = await removals[kind](server, leader, member);
        await expectWaiting(WAITING_FOR_BASE_UPDATE, 1);
        // The world's channel is free, so a post that could pass the waiting work would be done.
        const [late, elsewhere] = [
            postUntilTaken(member, "alliance", "Too late"),
            postUntilTaken(member, "world", "Behind it too"),
        ];
        await expectWaiting(WAITING_FOR_BASE_POST, 2);
        await held.release();

        expect((await posted(post)).seq).toBe(1);
        await removal.done();
        await refused(late, 409, "NOT_IN_ALLIANCE");
        if (kind === "deletion") {
            await refused(elsewhere, 401, "SESSION_REVOKED");
        } else {
            await posted(elsewhere);
        }
        await removal.pass;
        expect(await storedSeqs(key)).toEqual([1]);
    });

    it("a save of the poster's base, while its own posts keep coming", async () => {
        const server = await serverWith(settings);
        const { players } = await threeMembers(server);
        const member = players[1];

        const held = await holdPosts();
        const post = member.post("alliance", `${HELD} in progress`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const save = server.inject({
            method: "PATCH",
            url: `/bases/${member.id}/profile`,
            headers: member.headers,
            payload: { name: "Saved Between" },
        });
        await expectWaiting(WAITING_FOR_BASE_UPDATE, 1);
        const late = [
            postUntilTaken(member, "world", "After"),
            postUntilTaken(member, "alliance", "After"),
        ];
        await expectWaiting(WAITING_FOR_BASE_POST, 2);
        await held.release();

        expect((await posted(post)).author.name).not.toBe("Saved Between");
        expect((await save).statusCode).toBe(200);
        // The save came before both, though they came while the first post was in progress.
        for (const message of await Promise.all(late.map(posted))) {
            expect(message.author.name).toBe("Saved Between");
        }
    });

    it("a disband, while posts of its members keep coming, and none brings its channel back", async () => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, member, poster] = players;

        const held = await holdPosts();
        const post = poster.post("alliance", `${HELD} last words`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        // It has the others' bases by now, since it takes them by id.
        const disband = leader.alliance("/disband");
        await expectWaiting(WAITING_FOR_BASE_UPDATE, 1);
        const late = [leader, member, poster].map((player) =>
            postUntilTaken(player, "alliance", "Too late")
        );
        await expectWaiting(WAITING_FOR_BASE_POST, 3);
        await held.release();

        expect((await posted(post)).seq).toBe(1);
        expect((await disband).statusCode).toBe(200);
        for (const answer of late) {
            await refused(answer, 409, "NOT_IN_ALLIANCE");
        }
        expect(await channelRows(key)).toBe(0);
    });
});

describe("the lock order", () => {
    it("makes a post wait for a save of its base, and nothing else wait for the post", async () => {
        const server = await serverWith({ world: {}, alliance: {} });
        const [leader, member] = [await foundPlayer(server), await foundPlayer(server)];
        const { id } = await allianceOf(leader, member);

        const save = await hold(`select id from bases where id = '${member.id}' for update`);
        const post = postUntilTaken(member, "alliance", "After the save");
        await expectWaiting(WAITING_FOR_BASE_POST, 1);
        // The waiting post holds neither the alliance nor the channel.
        await (
            await hold(`select id from alliances where id = '${id}' for update nowait`)
        ).release();
        await posted(leader.post("alliance", "Meanwhile"));
        await save.release();
        expect((await posted(post)).seq).toBe(2);
    });

    it("gives up on a channel held past a second, also behind other waiting posts", async () => {
        const server = await serverWith({ world: {} });
        await openWorld(server);
        const posters = await Promise.all([1, 2, 3, 4, 5].map(() => foundPlayer(server)));
        await posted(posters[0].post("world", "Makes the channel"));

        const channel = await hold(
            `select * from chat_channels where key = '${await worldKey(posters[0])}' for update`
        );
        const posts = posters.map(async (poster) => {
            const start = performance.now();
            const answer = await poster.post("world", "Behind a stuck post");
            return { answer, ms: performance.now() - start };
        });
        const answers = await Promise.all(posts);
        await channel.release();

        for (const { answer, ms } of answers) {
            expect({ status: answer.statusCode, error: answer.json().error }).toEqual({
                status: 503,
                error: "SERVER_BUSY",
            });
            // A second, with room for a slow machine; the next limits are 5 and 10 seconds.
            expect(ms).toBeLessThan(1900);
        }
        expect(await storedSeqs(await worldKey(posters[0]))).toEqual([1]);
    });

    it("lets a base be saved and kicked behind a burst of its posts to a hung channel", async () => {
        const burst = 10;
        const pool = connectForTest(databaseUrl, { poolSize: burst + 2 });
        const server = await serverWith({ world: { postIntervalSeconds: 0 } }, 0, pool);
        await openWorld(server);
        const [leader, member] = [await foundPlayer(server), await foundPlayer(server)];
        await allianceOf(leader, member);
        await posted(member.post("world", "Makes the channel"));

        const channel = await hold(
            `select * from chat_channels where key = '${await worldKey(member)}' for update`
        );
        // Sent again while the channel hangs: a slow machine may need longer than the second that
        // each waits to get enough of them in line.
        const enough = new AbortController();
        onTestFinished(() => enough.abort());
        const posts = Array.from({ length: burst }, async () => {
            const refusals: Array<LightMyRequestResponse> = [];
            do {
                refusals.push(await member.post("world", "Never arrives"));
            } while (!enough.signal.aborted);
            return refusals;
        });
        // One waits for the channel, and so many for the base that a second for each of them
        // would be more than the 5 seconds that the save and the kick wait for a lock.
        await expect.poll(() => countWaiting(WAITING_FOR_BASE_POST), WAIT).toBeGreaterThan(5);
        const start = performance.now();
        const save = server.inject({
            method: "PATCH",
            url: `/bases/${member.id}/profile`,
            headers: member.headers,
            payload: { name: `Saved ${member.id.slice(0, 8)}` },
        });
        const kick = leader.alliance("/kick", { baseId: member.id });
        const answers = await Promise.all([save, kick]);
        const ms = performance.now() - start;
        // Only now: both were done while the channel still hung.
        enough.abort();
        const refusals = (await Promise.all(posts)).flat();
        await channel.release();

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        // A second for the base and one for the channel, with room for a slow machine.
        expect(ms).toBeLessThan(4000);
        expect(new Set(refusals.map((answer) => answer.json().error))).toEqual(
            new Set(["SERVER_BUSY"])
        );
        expect(await storedSeqs(await worldKey(member))).toEqual([1]);
    });

    it("gives up on its base after a second, and posts once when sent again", async () => {
        const server = await serverWith({ world: { postIntervalSeconds: 0 } });
        await openWorld(server);
        const player = await foundPlayer(server);
        const key = crypto.randomUUID();
        const send = () => player.post("world", "Behind a long save", { key });

        const save = await hold(`select id from bases where id = '${player.id}' for update`);
        const start = performance.now();
        const early = await send();
        const ms = performance.now() - start;
        await save.release();
        expect({ status: early.statusCode, error: early.json().error }).toEqual({
            status: 503,
            error: "SERVER_BUSY",
        });
        // A second, with room for a slow machine; the next limit is 5 seconds.
        expect(ms).toBeLessThan(1900);
        // Nor much sooner, or a post behind an ordinary save would be refused.
        expect(ms).toBeGreaterThan(900);

        const [again, repeat] = [await send(), await send()];
        expect(again.statusCode, again.body).toBe(201);
        expect(again.headers["idempotent-replayed"]).toBeUndefined();
        expect(repeat.headers["idempotent-replayed"]).toBe("true");
        expect(repeat.json()).toEqual(again.json());
        expect(await storedSeqs(await worldKey(player))).toEqual([1]);
    });

    it("leaves connections for reads while posts wait for a stuck channel", async () => {
        const pool = connectForTest(databaseUrl, { poolSize: CONNECTIONS });
        const server = await serverWith({ world: {} }, 0, pool);
        await openWorld(server);
        const posters = await Promise.all(
            Array.from({ length: CONNECTIONS + 2 }, () => foundPlayer(server))
        );
        await posted(posters[0].post("world", "Makes the channel"));

        const channel = await hold(
            `select * from chat_channels where key = '${await worldKey(posters[0])}' for update`
        );
        const posts = posters.map((poster) => poster.post("world", "Behind a stuck post"));
        await expectWaiting(WAITING_FOR_CHANNEL, CONNECTIONS);
        const start = performance.now();
        const read = await posters[0].read("world");
        // It gets a connection once the waiting posts give up, after their second.
        expect({ status: read.statusCode, fast: performance.now() - start < 3000 }).toEqual({
            status: 200,
            fast: true,
        });
        const answers = await Promise.all(posts);
        await channel.release();

        expect(answers.map((answer) => answer.json().error)).toEqual(
            posters.map(() => "SERVER_BUSY")
        );
    });

    it("leaves connections for reads while copies of one post wait for a stuck channel", async () => {
        const pool = connectForTest(databaseUrl, { poolSize: CONNECTIONS });
        const server = await serverWith({ world: {} }, 0, pool);
        await openWorld(server);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        await posted(other.post("world", "Makes the channel"));

        const channel = await hold(
            `select * from chat_channels where key = '${await worldKey(player)}' for update`
        );
        const key = crypto.randomUUID();
        // Sent again while the channel hangs: a slow machine may need longer than the second that
        // each waits to get enough of them in line.
        const enough = new AbortController();
        onTestFinished(() => enough.abort());
        const copies = Array.from({ length: 2 * CONNECTIONS }, async () => {
            const refusals: Array<LightMyRequestResponse> = [];
            do {
                refusals.push(await player.post("world", "Sent many times", { key }));
            } while (!enough.signal.aborted);
            return refusals;
        });
        await expectWaiting('insert into "action_keys"%', CONNECTIONS - 1);
        const start = performance.now();
        const read = await other.read("world");
        const ms = performance.now() - start;
        enough.abort();
        const refusals = (await Promise.all(copies)).flat();
        await channel.release();

        expect(read.statusCode).toBe(200);
        // As for posts with keys of their own: they give up during the same second or two.
        expect(ms).toBeLessThan(3000);
        expect(new Set(refusals.map((answer) => answer.json().error))).toEqual(
            new Set(["SERVER_BUSY"])
        );
        await posted(player.post("world", "Sent many times", { key }));
        expect(await storedSeqs(await worldKey(player))).toEqual([1, 2]);
    });

    it("waits as long as ever for anything after the channel", async () => {
        const server = await serverWith({ world: { postIntervalSeconds: 0 } });
        await openWorld(server);
        const player = await foundPlayer(server);

        const held = await holdPosts();
        const post = player.post("world", `${HELD} for a while`);
        await expectWaiting(WAITING_FOR_HOLD, 1);
        // Longer than the channel's wait, shorter than the ordinary lock limit.
        await expect
            .poll(async () => {
                const { rows } = await database.db.execute<{ count: number }>(`
                    select count(*)::int as count from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'
                    and query ilike '${WAITING_FOR_HOLD}'
                    and now() - query_start > interval '1500 milliseconds'
                `);
                return rows[0].count;
            }, WAIT)
            .toBe(1);
        await held.release();

        expect((await posted(post)).seq).toBe(1);
    });

    it("never deadlocks with what takes the same locks, in any mix", async () => {
        const server = await serverWith({
            world: { postIntervalSeconds: 0 },
            alliance: { postIntervalSeconds: 0 },
        });
        const players = await Promise.all(Array.from({ length: 8 }, () => foundPlayer(server)));
        const [leader, kicked, leaving, builder, helped, helper, ...others] = players;
        const { id } = await allianceOf(leader, ...players.slice(1));
        const help = await server.inject({
            method: "POST",
            url: `/bases/${helped.id}/builds`,
            headers: helped.headers,
            payload: { buildingId: "hall" },
        });
        expect(help.statusCode).toBe(201);
        const request = (
            await server.inject({
                method: "POST",
                url: `/bases/${helped.id}/alliance/build-help`,
                headers: helped.headers,
                payload: { buildingId: "hall", targetLevel: 1 },
            })
        ).json<{ id: string }>();

        const round = (index: number) =>
            players.flatMap((player) => [
                player.post("alliance", `Alliance ${index}`),
                player.post("world", `World ${index}`),
            ]);
        // Everything is sent at once; the disband comes in the middle of the posts.
        const answers = await Promise.all([
            ...round(1),
            leader.alliance("/kick", { baseId: kicked.id }),
            leaving.alliance("/leave"),
            server.inject({
                method: "POST",
                url: `/bases/${builder.id}/builds`,
                headers: builder.headers,
                payload: { buildingId: "hall" },
            }),
            helper.alliance(`/build-help/${request.id}/help`),
            server.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            }),
            ...round(2),
            ...others.map((player) => player.read("alliance")),
            leader.alliance("/disband"),
            ...round(3),
        ]);

        const outcomes = new Set(
            answers.map((answer) =>
                answer.statusCode < 300 ? "ok" : `${answer.statusCode} ${answer.json().error}`
            )
        );
        // A refusal is only ever for a base that the disband or the kick left outside.
        expect(
            [...outcomes].filter((outcome) => !["ok", "409 NOT_IN_ALLIANCE"].includes(outcome))
        ).toEqual([]);
        expect(await channelRows(`alliance:${id}`)).toBe(0);
    });
});

describe("direct chat", () => {
    it("is one thread of two bases, whichever of them posts or reads", async () => {
        const server = await serverWith({ direct: {} });
        const [lower, higher] = byId(await foundPlayer(server), await foundPlayer(server));
        const channel = { kind: "direct", baseIds: [lower.id, higher.id] };

        const first = await posted(higher.post(threadWith(lower), "  Hello there  "));
        expect(first).toEqual({
            id: expect.any(String),
            channel,
            seq: 1,
            kind: "text",
            authorBaseId: higher.id,
            author: { name: expect.any(String), avatar: "basic", frame: null, allianceTag: null },
            text: "Hello there",
            postedAt: now.toISOString(),
        });
        const second = await posted(lower.post(threadWith(higher), "Hi"));
        // An id in capitals is the same base.
        now = addSeconds(now, 5);
        const third = await posted(lower.post(`direct/${higher.id.toUpperCase()}`, "Hello?"));

        for (const [reader, other] of [
            [lower, higher],
            [higher, lower],
        ]) {
            for (const id of [other.id, other.id.toUpperCase()]) {
                expect(await page(reader.read(threadWith({ id })))).toEqual({
                    channel,
                    messages: [first, second, third],
                    next: 3,
                    lastSeq: 3,
                });
            }
            expect(seqs(await page(reader.read(threadWith(other), 1)))).toEqual([2, 3]);
        }
        expect(await storedSeqs(directKey(lower, higher))).toEqual([1, 2, 3]);
        expect(await threadCount(lower)).toBe(1);
    });

    it("refuses another world, the base itself and an unknown base, and makes nothing", async () => {
        const server = await serverWith({ direct: { maxLength: 5 } });
        const player = await foundPlayer(server);
        await openWorld(server);
        const elsewhere = await foundPlayer(server);
        const self = { id: player.id.toUpperCase() };
        const unknown = { id: crypto.randomUUID() };

        await refused(player.post(threadWith(elsewhere), "Hello"), 409, "WRONG_WORLD");
        await refused(elsewhere.post(threadWith(player), "Hello"), 409, "WRONG_WORLD");
        for (const answer of [
            player.post(threadWith(self), "Hello"),
            player.read(threadWith(self)),
        ]) {
            await refused(answer, 400, "INVALID_RECIPIENT");
        }
        for (const answer of [
            player.post(threadWith(unknown), "Hello"),
            player.read(threadWith(unknown)),
        ]) {
            await refused(answer, 400, "UNKNOWN_BASE");
        }
        expect((await player.read("direct/nobody")).statusCode).toBe(400);
        await refused(player.post(threadWith(elsewhere), "123456"), 400, "CHAT_TEXT_TOO_LONG");

        expect(await threadCount(player)).toBe(0);
    });

    it("is read by its two bases only", async () => {
        const server = await serverWith({ direct: {} });
        const [first, second, third] = await Promise.all([1, 2, 3].map(() => foundPlayer(server)));
        await posted(first.post(threadWith(second), "Between us"));

        // The routes of another's base answer as for the other channels.
        for (const url of [first, second].map(
            ({ id }) => `/bases/${id}/chat/${threadWith(id === first.id ? second : first)}/messages`
        )) {
            await refused(
                server.inject({ method: "GET", url, headers: third.headers }),
                404,
                "NOT_FOUND"
            );
            await refused(
                server.inject({
                    method: "POST",
                    url,
                    headers: third.headers,
                    payload: { text: "Me too" },
                }),
                404,
                "NOT_FOUND"
            );
        }
        // With its own base it only reaches threads of its own.
        for (const other of [first, second]) {
            expect(await page(third.read(threadWith(other)))).toMatchObject({
                messages: [],
                lastSeq: 0,
            });
        }
        expect(await storedSeqs(directKey(first, second))).toEqual([1]);
    });

    it("makes nothing when an empty thread is read", async () => {
        const server = await serverWith({ direct: {} });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];

        for (const after of [undefined, 0, 7]) {
            expect(await page(player.read(threadWith(other), after))).toEqual({
                channel: { kind: "direct", baseIds: byId(player, other).map(({ id }) => id) },
                messages: [],
                next: 0,
                lastSeq: 0,
            });
        }
        expect(await channelRows(directKey(player, other))).toBe(0);
        expect(await threadCount(player)).toBe(0);
    });

    it("makes one thread when both bases post first at once, on two servers", async () => {
        const [one, two] = [await serverWith({ direct: {} }), await serverWith({ direct: {} })];
        const [first, second] = [await foundPlayer(one), await foundPlayer(one)];

        const held = await holdPosts();
        const slow = first.post(threadWith(second), `${HELD} first`, { on: one });
        await expectWaiting(WAITING_FOR_HOLD, 1);
        const fast = second.post(threadWith(first), "Also first", { on: two });
        await expectWaiting(WAITING_FOR_CHANNEL, 1);
        await held.release();

        expect([(await posted(slow)).seq, (await posted(fast)).seq]).toEqual([1, 2]);
        expect(await storedSeqs(directKey(first, second))).toEqual([1, 2]);
        expect(await threadCount(first)).toBe(1);
    });

    it("counts the interval and what it requires for the poster, thread by thread", async () => {
        const server = await serverWith({
            direct: {
                postIntervalSeconds: 10,
                requires: { levels: [{ buildingId: "hall", level: 1 }] },
            },
        });
        const [player, other, third] = await Promise.all([1, 2, 3].map(() => foundPlayer(server)));
        for (const { id, headers } of [player, other]) {
            const build = await server.inject({
                method: "POST",
                url: `/bases/${id}/builds`,
                headers,
                payload: { buildingId: "hall" },
            });
            expect(build.statusCode).toBe(201);
        }
        now = addSeconds(now, 60);

        await posted(player.post(threadWith(other), "One"));
        await refused(player.post(threadWith(other), "Two"), 409, "CHAT_RATE_LIMITED");
        await posted(other.post(threadWith(player), "The other's own wait"));
        await posted(player.post(threadWith(third), "Another thread"));
        await refused(third.post(threadWith(player), "Not yet"), 403, "CHAT_REQUIREMENTS_NOT_MET");
        expect(texts(await page(third.read(threadWith(player))))).toEqual(["Another thread"]);
    });

    it("keeps the newest `keep` of both bases together", async () => {
        const server = await serverWith({ direct: { keep: 3, postIntervalSeconds: 0 } });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        for (const text of ["1", "2", "3"]) {
            await posted(player.post(threadWith(other), text));
            await posted(other.post(threadWith(player), `re: ${text}`));
        }

        expect(await storedSeqs(directKey(player, other))).toEqual([4, 5, 6]);
        expect(texts(await page(player.read(threadWith(other), 0)))).toEqual([
            "re: 2",
            "3",
            "re: 3",
        ]);
    });

    it("stays readable when the bases' worlds and alliances change", async () => {
        const server = await serverWith({ direct: { postIntervalSeconds: 0 } });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        await allianceOf(player, other);
        await posted(player.post(threadWith(other), "As allies"));

        expect((await other.alliance("/leave")).statusCode).toBe(200);
        await posted(other.post(threadWith(player), "As strangers"));
        await openWorld(server);
        await database.db.execute(`
            update bases set home_world_id = (select id from worlds order by number desc limit 1)
            where id = '${other.id}'
        `);
        await refused(player.post(threadWith(other), "Too far"), 409, "WRONG_WORLD");

        for (const [reader, writer] of [
            [player, other],
            [other, player],
        ]) {
            expect(texts(await page(reader.read(threadWith(writer))))).toEqual([
                "As allies",
                "As strangers",
            ]);
            expect((await threadsOf(reader.threads())).threads).toMatchObject([
                { otherBaseId: writer.id, lastSeq: 2, lastMessage: { text: "As strangers" } },
            ]);
        }
    });

    it("lets the other base save and sign in while messages to it are in progress", async () => {
        // With `requires`, each post settles its poster before it goes on.
        const server = await serverWith({ direct: { requires: {} } });
        const [recipient, first, second] = await Promise.all(
            [1, 2, 3].map(() => foundPlayer(server))
        );
        await posted(second.post(threadWith(recipient), "Makes the thread"));
        now = addSeconds(now, 5);

        // One message makes its thread, the other is in one that is there.
        const held = await holdPosts();
        const messages = [first, second].map((sender) =>
            sender.post(threadWith(recipient), `${HELD} in progress`)
        );
        await expectWaiting(WAITING_FOR_HOLD, 2);

        const renamed = await server.inject({
            method: "PATCH",
            url: `/bases/${recipient.id}/profile`,
            headers: recipient.headers,
            payload: { name: `Saved ${recipient.id.slice(0, 8)}` },
        });
        expect(renamed.statusCode, renamed.body).toBe(200);
        // The locks of a save of several bases, and of a sign-in, a link and a ban.
        const free = await hold(`
            select id from bases where id = '${recipient.id}' for update nowait;
            select id from accounts where id = (
                select account_id from bases where id = '${recipient.id}'
            ) for no key update nowait
        `);
        await free.release();

        await held.release();
        expect((await Promise.all(messages.map(posted))).map(({ seq }) => seq)).toEqual([1, 2]);
    });

    it("goes through while the other base is being saved, also the first message", async () => {
        const server = await serverWith({ direct: {} });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];

        const save = await hold(`select id from bases where id = '${other.id}' for update`);
        expect((await posted(player.post(threadWith(other), "Meanwhile"))).seq).toBe(1);
        await save.release();
    });

    it("locks the poster's base, then the other's account, then the thread", async () => {
        const server = await serverWith({ direct: { postIntervalSeconds: 0 } });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        await posted(player.post(threadWith(other), "Makes the thread"));
        const base = `select id from bases where id = '${player.id}' for update`;
        const account = `
            select id from accounts
            where id = (select account_id from bases where id = '${other.id}') for update
        `;
        const thread = `
            select key from chat_channels where key = '${directKey(player, other)}' for update
        `;

        // A deletion takes its bases, then its account. Two bases that write to each other while
        // both are deleted would wait in a circle if a post took the account first.
        const save = await hold(base);
        const behindBase = postUntilTaken(player, threadWith(other), "Behind the base");
        await expectWaiting(WAITING_FOR_BASE_POST, 1);
        await (await hold(`${account} nowait`)).release();
        await (await hold(`${thread} nowait`)).release();
        await save.release();
        expect((await posted(behindBase)).seq).toBe(2);

        const deletion = await hold(account);
        const behindAccount = player.post(threadWith(other), "Behind the account");
        await expectWaiting('%from "accounts"%for key share', 1);
        await (await hold(`${thread} nowait`)).release();
        await deletion.release();
        expect((await posted(behindAccount)).seq).toBe(3);
    });

    it("never deadlocks when both write at once and their bases are saved meanwhile", async () => {
        const settings = { direct: { postIntervalSeconds: 0 } };
        const servers = [await serverWith(settings), await serverWith(settings)];
        const [player, other] = [await foundPlayer(servers[0]), await foundPlayer(servers[0])];
        const unitOfWork = new PgUnitOfWork(database.db);
        const rename = ({ id, headers }: Player, name: string) =>
            servers[0].inject({
                method: "PATCH",
                url: `/bases/${id}/profile`,
                headers,
                payload: { name },
            });

        for (const round of range(1, 10)) {
            const answers = await Promise.all([
                ...servers.flatMap((on) => [
                    player.post(threadWith(other), `There ${round}`, { on }),
                    other.post(threadWith(player), `Back ${round}`, { on }),
                ]),
                rename(player, `Saved ${player.id.slice(0, 4)} ${round}`),
                rename(other, `Saved ${other.id.slice(0, 4)} ${round}`),
                // What an attack or a transfer between them locks.
                unitOfWork.run(({ bases }) => bases.lockByIds([player.id, other.id])),
                player.read(threadWith(other)),
            ]);
            for (const answer of answers) {
                expect(answer?.statusCode ?? 200, answer?.body).toBeLessThan(300);
            }
        }
        expect(await storedSeqs(directKey(player, other))).toEqual(range(1, 40));
    });
});

/** The thread with `base` as a list shows it, whatever the profile, with `message` its newest. */
const threadView = (base: Player, lastSeq: number, message: ChatMessageView, unread: number) => ({
    otherBaseId: base.id,
    profile: expect.objectContaining({ baseId: base.id }),
    lastSeq,
    lastMessage: {
        text: message.text,
        authorBaseId: message.authorBaseId,
        postedAt: message.postedAt,
    },
    unread,
});

const otherIds = ({ threads }: ChatThreadsPage) => threads.map(({ otherBaseId }) => otherBaseId);

/** How many messages the base has unread in its thread with `other`, by its list. */
const unreadWith = async (player: Player, other: Player, on?: FastifyInstance) =>
    (await threadsOf(player.threads(null, on))).threads.find(
        ({ otherBaseId }) => otherBaseId === other.id
    )?.unread;

describe("the list of direct threads", () => {
    it("shows each with the other base as it is now, and the newest message", async () => {
        const server = await serverWith({ direct: {} });
        const [player, other, third] = await Promise.all([1, 2, 3].map(() => foundPlayer(server)));
        expect(await threadsOf(player.threads())).toEqual({ threads: [], next: null });

        await posted(player.post(threadWith(other), "Hello"));
        now = addSeconds(now, 5);
        const newest = await posted(player.post(threadWith(other), "Anyone there?"));
        now = addSeconds(now, 1);
        const reply = await posted(third.post(threadWith(player), "I am"));
        const renamed = await server.inject({
            method: "PATCH",
            url: `/bases/${other.id}/profile`,
            headers: other.headers,
            payload: { name: `Now ${other.id.slice(0, 8)}` },
        });
        expect(renamed.statusCode, renamed.body).toBe(200);
        const { tag } = await allianceOf(other);

        const { threads, next } = await threadsOf(player.threads());
        expect(threads).toEqual([threadView(third, 1, reply, 1), threadView(other, 2, newest, 0)]);
        expect(next).toBeNull();
        expect(threads[1].profile).toEqual({
            baseId: other.id,
            name: `Now ${other.id.slice(0, 8)}`,
            avatar: "basic",
            frame: null,
            motto: null,
            allianceTag: tag,
            power: 0,
        });
        expect(threads[0].profile.allianceTag).toBeNull();
        expect((await threadsOf(other.threads())).threads).toEqual([
            threadView(player, 2, newest, 2),
        ]);

        // A new message in the older thread takes it to the top.
        now = addSeconds(now, 1);
        const latest = await posted(other.post(threadWith(player), "Here"));
        expect((await threadsOf(player.threads())).threads).toEqual([
            threadView(other, 3, latest, 1),
            threadView(third, 1, reply, 1),
        ]);
    });

    it("says how many messages of the other base are unread, as a mark there does", async () => {
        const settings = { direct: { keep: 500 } };
        const server = await serverWith(settings);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const key = await fillThread(other, player, 250);

        // Without a mark the whole thread counts, for the one who didn't write it.
        expect([await unreadWith(player, other), await unreadWith(other, player)]).toEqual([
            100, 0,
        ]);
        for (const [seq, unread] of [
            [150, 100],
            [151, 99],
            [100, 99],
        ]) {
            expect(await standing(player.mark(threadWith(other), seq))).toEqual({
                lastSeq: 250,
                unread,
            });
            expect(await unreadWith(player, other)).toBe(unread);
        }

        // Neither a removed message nor one that a lower `keep` hides counts.
        await database.db.execute(
            `update chat_messages set removed_at = now() where channel_key = '${key}' and seq = 250`
        );
        expect(await unreadWith(player, other)).toBe(98);
        expect(await unreadWith(player, other, await serverWith({ direct: { keep: 20 } }))).toBe(
            19
        );

        await standing(player.mark(threadWith(other), 250));
        await posted(player.post(threadWith(other), "Own"));
        expect(await unreadWith(player, other)).toBe(0);
        expect(await unreadWith(other, player)).toBe(1);
    });

    it("counts by the mark when another transaction holds messages that it reads", async () => {
        const server = await serverWith({ direct: {} });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const key = await fillThread(other, player, 5);
        const stillListed = async () => {
            const { rows } = await database.db.execute<{ seq: string }>(
                `select seq from chat_messages where channel_key = '${key}'
                    and not read_by_recipient order by seq`
            );
            return rows.map(({ seq }) => Number(seq));
        };

        // As the deletion of the other account does while it gives them the fallback name.
        const rename = await hold(
            `update chat_messages set author = '{}' where channel_key = '${key}' and seq <= 2`
        );
        expect(await standing(player.mark(threadWith(other), 4))).toEqual({
            lastSeq: 5,
            unread: 1,
        });
        expect(await unreadWith(player, other)).toBe(1);
        await rename.release();
        expect(await stillListed()).toEqual([1, 2, 5]);
        const { direct } = (await player.summary()).json<ChatSummary>();
        expect(direct).toEqual({ unreadThreads: 1, unread: 1 });

        // The next mark there takes them out, also one that moves nothing.
        await standing(player.mark(threadWith(other), 1));
        expect(await stillListed()).toEqual([5]);
        expect(await unreadWith(player, other)).toBe(1);
    });

    it("stays right while both bases post and mark at once, on two servers", async () => {
        const settings = { direct: { postIntervalSeconds: 0, keep: 3 } };
        const servers = [await serverWith(settings), await serverWith(settings)];
        const pair = [await foundPlayer(servers[0]), await foundPlayer(servers[0])] as const;
        const [player, other] = pair;
        const both = [
            [player, other],
            [other, player],
        ] as const;

        for (let round = 0; round < 10; round += 1) {
            const answers = await Promise.all(
                both.flatMap(([base, partner]) =>
                    servers.flatMap((on) => [
                        base.post(threadWith(partner), "Hello", { on }),
                        base.mark(threadWith(partner), 1000, on),
                    ])
                )
            );
            expect(new Set(answers.map(({ statusCode }) => statusCode))).toEqual(
                new Set([200, 201])
            );
            for (const [base, partner] of both) {
                const { lastSeq, unread } = await standing(base.mark(threadWith(partner)));
                expect(lastSeq).toBe(4 * (round + 1));
                expect(await unreadWith(base, partner)).toBe(unread);
            }
        }
    });

    it("is the base's own, and takes only a cursor it gave", async () => {
        const server = await serverWith({ direct: {} });
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        await posted(player.post(threadWith(other), "Hello"));

        const url = `/bases/${player.id}/chat/direct`;
        await refused(
            server.inject({ method: "GET", url, headers: other.headers }),
            404,
            "NOT_FOUND"
        );
        expect((await server.inject({ method: "GET", url })).statusCode).toBe(401);
        const at = now.toISOString();
        for (const after of [
            "1",
            at,
            `x/${other.id}`,
            `${at}/x`,
            `${at}/${other.id}/1`,
            // A time that Postgres doesn't have.
            `0000-01-01T00:00:00Z/${other.id}`,
        ]) {
            expect((await player.threads(after)).statusCode, after).toBe(400);
        }
        for (const time of ["0001-01-01T00:00:00Z", "9999-12-31T23:59:59.999Z"]) {
            await threadsOf(player.threads(`${time}/${other.id}`));
        }
    });

    describe("in pages", () => {
        const COUNT = CHAT_THREADS_PAGE_SIZE + 5;

        /**
         * A base with COUNT threads, listed newest first: one alone, then two at each time, so a
         * page ends between two of the same time. The other bases' ids are on both sides of its own.
         */
        async function busyBase(server: FastifyInstance) {
            const players = byId(
                ...(await Promise.all(Array.from({ length: COUNT + 1 }, () => foundPlayer(server))))
            );
            const [reader] = players.splice(COUNT / 2, 1);
            // Places in the list from the last to the first, mixed over the ids.
            const others = players.map((_, index) => players[(index * 7) % COUNT]);
            const listed: Array<{ other: Player; at: Date }> = [];
            for (const [index, other] of others.entries()) {
                if (index % 2 === 0) {
                    now = addSeconds(now, 1);
                }
                await posted(other.post(threadWith(reader), "Hello"));
                listed.push({ other, at: now });
            }
            listed.sort(
                (left, right) =>
                    right.at.getTime() - left.at.getTime() ||
                    (left.other.id < right.other.id ? 1 : -1)
            );
            now = addSeconds(now, 60);
            return { reader, others: listed.map(({ other }) => other) };
        }

        it("gives each thread once, also those of the same time, and what moves on top", async () => {
            const settings = { direct: { postIntervalSeconds: 0 } };
            const server = await serverWith(settings);
            const { reader, others } = await busyBase(server);
            const order = others.map(({ id }) => id);

            const first = await threadsOf(reader.threads());
            const second = await threadsOf(reader.threads(first.next));
            expect(first.threads).toHaveLength(CHAT_THREADS_PAGE_SIZE);
            const [last, next] = [first.threads.at(-1)!, second.threads[0]];
            expect(last.lastMessage.postedAt).toBe(next.lastMessage.postedAt);
            expect([...otherIds(first), ...otherIds(second)]).toEqual(order);
            expect(second.next).toBeNull();
            // A last page that is full says so too.
            const fifth = first.threads[4];
            const full = await threadsOf(
                reader.threads(`${fifth.lastMessage.postedAt}/${fifth.otherBaseId}`)
            );
            expect(otherIds(full)).toEqual(order.slice(5));
            expect(full.next).toBeNull();

            // Between the two pages, a thread of the second page and one of the first get a message.
            const [unread, read] = [others.at(-2)!, others[3]];
            await posted(unread.post(threadWith(reader), "Me too"));
            now = addSeconds(now, 1);
            await posted(reader.post(threadWith(read), "Again"));
            const rest = await threadsOf(reader.threads(first.next));
            expect(otherIds(rest)).toEqual(otherIds(second).filter((id) => id !== unread.id));
            const again = await threadsOf(reader.threads());
            expect(otherIds(again).slice(0, 2)).toEqual([read.id, unread.id]);
            // The place of the thread the first page ended with is still a cursor when it moves.
            await posted(others[CHAT_THREADS_PAGE_SIZE - 1].post(threadWith(reader), "And me"));
            expect(await threadsOf(reader.threads(first.next))).toEqual(rest);

            // A server whose clock is behind can move a thread down: then it comes twice.
            const behind = await serverWith(settings, -SECONDS_PER_DAY);
            await posted(others[0].post(threadWith(reader), "From yesterday", { on: behind }));
            const down = await threadsOf(reader.threads(first.next));
            expect(down.threads.at(-1)).toMatchObject({ otherBaseId: others[0].id, lastSeq: 2 });
        });
    });
});

/** How many direct threads the database holds for the base. */
async function threadCount({ id }: Player): Promise<number> {
    const { rows } = await database.db.execute<{ count: number }>(`
        select count(*)::int as count from chat_channels
        where '${id}' in (lower_base_id::text, higher_base_id::text) or key like '%${id}%'
    `);
    return rows[0].count;
}

/** Where a mark says the base stands. */
async function standing(response: Promise<LightMyRequestResponse>) {
    const marked = await response;
    expect(marked.statusCode, marked.body).toBe(200);
    const { lastSeq, unread } = marked.json<ChatChannelSummary>();
    return { lastSeq, unread };
}

/** Adds `count` messages of `author` to its world's channel, as fast as the database can. */
async function fillWorld(author: Player, count: number): Promise<string> {
    const key = await worldKey(author);
    await database.db.execute(`
        insert into chat_channels (key, kind, last_seq, last_posted_at)
            values ('${key}', 'world', ${count}, now());
        insert into chat_messages (channel_key, seq, id, kind, author_base_id, author, text, posted_at)
            select '${key}', seq, gen_random_uuid(), 'text', '${author.id}', '{}', 'Hello', now()
            from generate_series(1, ${count}) seq;
    `);
    return key;
}

/** Adds `count` messages of `author` to its new thread with `other`, as `fillWorld` does. */
async function fillThread(author: Player, other: Player, count: number): Promise<string> {
    const key = directKey(author, other);
    const [lower, higher] = byId(author, other);
    await database.db.execute(`
        insert into chat_channels (key, kind, lower_base_id, higher_base_id, last_seq, last_posted_at)
            values ('${key}', 'direct', '${lower.id}', '${higher.id}', ${count}, now());
        insert into chat_messages (channel_key, seq, id, kind, author_base_id, author, text, posted_at)
            select '${key}', seq, gen_random_uuid(), 'text', '${author.id}', '{}', 'Hello', now()
            from generate_series(1, ${count}) seq;
    `);
    return key;
}

/** The bases with a mark in the channel, and how far they have read. */
async function marksIn(key: string): Promise<Record<string, number>> {
    const { rows } = await database.db.execute<{ baseId: string; seq: string }>(
        `select base_id as "baseId", read_seq as seq from chat_reads where channel_key = '${key}'`
    );
    return Object.fromEntries(rows.map(({ baseId, seq }) => [baseId, Number(seq)]));
}

describe("what a base has read", () => {
    const settings = {
        world: { postIntervalSeconds: 0 },
        alliance: { postIntervalSeconds: 0 },
        direct: { postIntervalSeconds: 0 },
    };

    it("moves forward only, stops at the newest message, and leaves out own and removed", async () => {
        const server = await serverWith(settings);
        await openWorld(server);
        const [reader, author] = [await foundPlayer(server), await foundPlayer(server)];
        for (const [player, text] of [
            [author, "1"],
            [author, "2"],
            [reader, "3, own"],
            [author, "4, removed"],
            [author, "5"],
        ] as const) {
            await posted(player.post("world", text));
        }
        const key = await worldKey(reader);
        await database.db.execute(
            `update chat_messages set removed_at = now() where channel_key = '${key}' and seq = 4`
        );

        const answer = await reader.mark("world");
        expect(answer.json()).toEqual({
            channel: { kind: "world", worldId: key.slice("world:".length) },
            lastSeq: 5,
            unread: 3,
        });
        expect(await standing(reader.mark("world", 2))).toEqual({ lastSeq: 5, unread: 1 });
        expect(await standing(reader.mark("world", 1))).toEqual({ lastSeq: 5, unread: 1 });
        expect(await standing(author.mark("world"))).toEqual({ lastSeq: 5, unread: 1 });

        // Past the newest message, it reads only what is there: the next one is unread.
        expect(await standing(reader.mark("world", 1000))).toEqual({ lastSeq: 5, unread: 0 });
        await posted(author.post("world", "6"));
        expect(await standing(reader.mark("world"))).toEqual({ lastSeq: 6, unread: 1 });
    });

    it("counts at most 100, and only what the channel still shows", async () => {
        const server = await serverWith({ world: { keep: 500 } });
        await openWorld(server);
        const [reader, author] = [await foundPlayer(server), await foundPlayer(server)];
        await fillWorld(author, 250);

        expect(await standing(reader.mark("world"))).toEqual({ lastSeq: 250, unread: 100 });
        expect(await standing(reader.mark("world", 150))).toEqual({ lastSeq: 250, unread: 100 });
        expect(await standing(reader.mark("world", 151))).toEqual({ lastSeq: 250, unread: 99 });
        // A pack update lowers `keep`: reads show 20 at once, though the others are still stored.
        const keepsFewer = await serverWith({ world: { keep: 20 } });
        expect(await standing(reader.mark("world", 0, keepsFewer))).toEqual({
            lastSeq: 250,
            unread: 20,
        });
    });

    it("starts when the base is founded, whatever the servers' clocks say", async () => {
        const server = await serverWith(settings);
        await openWorld(server);
        const first = await foundPlayer(server);
        // Of two servers with clocks a day apart, the one that is ahead takes the old messages.
        const ahead = await serverWith(settings, SECONDS_PER_DAY);
        await posted(first.post("world", "Before", { on: ahead }));
        await posted(first.post("world", "Before", { on: ahead }));
        const second = await foundPlayer(server);

        expect(await standing(second.mark("world"))).toEqual({ lastSeq: 2, unread: 0 });
        await posted(first.post("world", "After"));
        expect(await standing(second.mark("world"))).toEqual({ lastSeq: 3, unread: 1 });

        // One founded before the channel's first message has it all to read.
        await posted(second.post("world", "From the second"));
        expect(await standing(first.mark("world"))).toEqual({ lastSeq: 4, unread: 1 });
    });

    it("starts when the base joins an alliance, also when it comes back", async () => {
        const server = await serverWith(settings);
        const [leader, member] = [await foundPlayer(server), await foundPlayer(server)];
        const { id } = await allianceOf(leader);
        const join = async () => {
            expect((await member.alliance("/request", { allianceId: id })).statusCode).toBe(200);
            const approved = await leader.alliance("/approve", { baseId: member.id });
            expect(approved.statusCode, approved.body).toBe(200);
        };
        await posted(leader.post("alliance", "1, before"));
        await posted(leader.post("alliance", "2, before"));

        await join();
        expect(await standing(member.mark("alliance"))).toEqual({ lastSeq: 2, unread: 0 });
        await posted(leader.post("alliance", "3, unread"));
        expect(await standing(member.mark("alliance"))).toEqual({ lastSeq: 3, unread: 1 });

        expect((await member.alliance("/leave")).statusCode).toBe(200);
        await posted(leader.post("alliance", "4, while away"));
        now = addSeconds(now, 60);
        await join();
        expect(await standing(member.mark("alliance"))).toEqual({ lastSeq: 4, unread: 0 });
        await posted(leader.post("alliance", "5"));
        expect(await standing(member.mark("alliance"))).toEqual({ lastSeq: 5, unread: 1 });
    });

    it("is refused for a kind that is off, outside an alliance, and to anyone else", async () => {
        const server = await serverWith(settings);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const worldOnly = await serverWith({ world: {} });

        await refused(player.mark("alliance", 1, worldOnly), 409, "NOT_ENABLED");
        await refused(player.mark("alliance", 1), 409, "NOT_IN_ALLIANCE");
        for (const seq of [-1, 1.5, "1", null, 2 ** 53]) {
            expect((await player.mark("world", seq)).statusCode, String(seq)).toBe(400);
        }
        const url = `/bases/${player.id}/chat/world/read`;
        const payload = { seq: 1 };
        await refused(
            server.inject({ method: "POST", url, headers: other.headers, payload }),
            404,
            "NOT_FOUND"
        );
        expect((await server.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    });

    it.each([
        ["first", "world"],
        ["later", "world"],
        ["first", "direct"],
        ["later", "direct"],
    ])("keeps the higher of two %s marks at once in %s chat", async (which, chat) => {
        const [server, second] = [await serverWith(settings), await serverWith(settings)];
        for (const order of [
            [3, 5],
            [5, 3],
        ]) {
            await openWorld(server);
            const [reader, author] = [await foundPlayer(server), await foundPlayer(server)];
            const kind = chat === "world" ? chat : threadWith(author);
            const key =
                chat === "world" ? await fillWorld(author, 6) : await fillThread(author, reader, 6);
            const first = which === "first";
            if (!first) {
                await standing(reader.mark(kind, 1));
            }
            // A mark of the test's own that never commits: both wait for it, then go in turn.
            const own = await hold(
                first
                    ? `insert into chat_reads values ('${key}', '${reader.id}', 6)`
                    : `update chat_reads set read_seq = 6 where base_id = '${reader.id}'`
            );
            const waiting = first ? WAITING_FOR_FIRST_MARK : WAITING_FOR_MARK;
            const marks = [reader.mark(kind, order[0])];
            await expectWaiting(waiting, 1);
            marks.push(reader.mark(kind, order[1], second));
            await expectWaiting(waiting, 2);
            await own.release();

            await Promise.all(marks.map(standing));
            expect(await marksIn(key)).toEqual({ [reader.id]: 5 });
        }
    });

    it("holds up no post, save or kick, and a base kicked meanwhile marks nothing", async () => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, first, later] = players;
        await posted(leader.post("alliance", "Hello"));
        await posted(leader.post("alliance", "Anyone?"));
        await standing(later.mark("alliance", 1));

        // One base makes its first mark and one moves its mark; both hold what they lock.
        const held = await holdMarks();
        const marks = [first.mark("alliance", 2), later.mark("alliance", 2)];
        await expectWaiting(WAITING_FOR_FIRST_MARK, 1);
        await expectWaiting(WAITING_FOR_MARK, 1);
        for (const [index, player] of [first, later].entries()) {
            await posted(player.post("alliance", "Here"));
            const save = await server.inject({
                method: "PATCH",
                url: `/bases/${player.id}/profile`,
                headers: player.headers,
                payload: { name: `Marking ${index} ${player.id.slice(0, 4)}` },
            });
            expect(save.statusCode, save.body).toBe(200);
            const kick = await leader.alliance("/kick", { baseId: player.id });
            expect(kick.statusCode, kick.body).toBe(200);
        }
        expect(await countWaiting('%"chat_reads"%')).toBe(2);
        await held.release();

        for (const mark of marks) {
            await refused(mark, 409, "NOT_IN_ALLIANCE");
        }
        expect(await marksIn(key)).toEqual({ [later.id]: 1 });
    });

    it("is each base's own in a direct thread, which counts whole without one", async () => {
        const server = await serverWith(settings);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const key = directKey(player, other);
        for (const [author, reader] of [
            [other, player],
            [other, player],
            [player, other],
            [other, player],
        ]) {
            await posted(author.post(threadWith(reader), "Hello"));
        }

        expect((await player.mark(threadWith(other))).json()).toEqual({
            channel: { kind: "direct", baseIds: byId(player, other).map(({ id }) => id) },
            lastSeq: 4,
            unread: 3,
        });
        expect(await standing(other.mark(threadWith(player)))).toEqual({ lastSeq: 4, unread: 1 });

        expect(await standing(player.mark(threadWith(other), 2))).toEqual({
            lastSeq: 4,
            unread: 1,
        });
        expect(await standing(player.mark(threadWith(other), 1))).toEqual({
            lastSeq: 4,
            unread: 1,
        });
        expect(await marksIn(key)).toEqual({ [player.id]: 2 });
        expect(await standing(other.mark(threadWith(player), 1000))).toEqual({
            lastSeq: 4,
            unread: 0,
        });
        expect(await marksIn(key)).toEqual({ [player.id]: 2, [other.id]: 4 });

        // The next message is unread, for the one who didn't write it.
        await posted(player.post(threadWith(other), "Bye"));
        expect(await standing(other.mark(threadWith(player)))).toEqual({ lastSeq: 5, unread: 1 });
        expect(await standing(player.mark(threadWith(other)))).toEqual({ lastSeq: 5, unread: 1 });
    });

    it("makes nothing in an empty direct thread, and is refused where reading is", async () => {
        const server = await serverWith(settings);
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        const worldOnly = await serverWith({ world: {} });

        expect(await standing(player.mark(threadWith(other), 5))).toEqual({
            lastSeq: 0,
            unread: 0,
        });
        expect(await channelRows(directKey(player, other))).toBe(0);
        await posted(other.post(threadWith(player), "Hello"));
        expect(await standing(player.mark(threadWith(other)))).toEqual({ lastSeq: 1, unread: 1 });

        await refused(player.mark(threadWith(player), 1), 400, "INVALID_RECIPIENT");
        await refused(player.mark(`direct/${crypto.randomUUID()}`, 1), 400, "UNKNOWN_BASE");
        await refused(player.mark(threadWith(other), 1, worldOnly), 409, "NOT_ENABLED");
        expect((await player.mark(threadWith(other), -1)).statusCode).toBe(400);
        const stranger = { method: "POST", headers: other.headers, payload: { seq: 1 } } as const;
        const url = `/bases/${player.id}/chat/direct/${other.id}/read`;
        await refused(server.inject({ ...stranger, url }), 404, "NOT_FOUND");
        expect(await marksIn(directKey(player, other))).toEqual({});
    });

    it("holds up no message of either base of a thread, and loses none", async () => {
        const [server, second] = [await serverWith(settings), await serverWith(settings)];
        const [player, other] = [await foundPlayer(server), await foundPlayer(server)];
        await posted(player.post(threadWith(other), "1"));
        await posted(other.post(threadWith(player), "2"));
        await standing(player.mark(threadWith(other), 1));

        // One base moves its mark and the other makes its first; both hold what they lock.
        const held = await holdMarks();
        const marks = [player.mark(threadWith(other), 2), other.mark(threadWith(player), 2)];
        await expectWaiting(WAITING_FOR_MARK, 1);
        await expectWaiting(WAITING_FOR_FIRST_MARK, 1);
        await posted(player.post(threadWith(other), "3", { on: second }));
        await posted(other.post(threadWith(player), "4", { on: second }));
        expect(await countWaiting('%"chat_reads"%')).toBe(2);
        await held.release();

        // The messages that came meanwhile are unread.
        for (const mark of marks) {
            expect(await standing(mark)).toEqual({ lastSeq: 4, unread: 1 });
        }
        expect(await marksIn(directKey(player, other))).toEqual({
            [player.id]: 2,
            [other.id]: 2,
        });
    });

    it("waits for no lock on the base, the alliance or the channel", async () => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, member] = players;
        await posted(leader.post("alliance", "Hello"));
        await posted(leader.post("alliance", "Anyone?"));

        const locks = await hold(`
            select 1 from alliances where id = '${key.slice("alliance:".length)}' for update;
            select 1 from bases where id = '${member.id}' for update;
            update chat_channels set last_posted_at = now() where key = '${key}';
        `);
        for (const seq of [1, 2, 2]) {
            expect(await standing(member.mark("alliance", seq))).toEqual({
                lastSeq: 2,
                unread: 2 - seq,
            });
        }
        await locks.release();
    });

    it("goes with the channel, and a mark that waits for the disband leaves nothing", async () => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, marked, late] = players;
        await posted(leader.post("alliance", "Hello"));
        await standing(marked.mark("alliance", 1));
        // Those of a full alliance, and of more bases that left it.
        await database.db.execute(`
            insert into chat_reads (channel_key, base_id, read_seq)
            select '${key}', gen_random_uuid(), 1 from generate_series(1, 300)
        `);

        // The disband has deleted the channel, and waits for one of its marks.
        const mark = await hold(
            `select 1 from chat_reads where base_id = '${marked.id}' and channel_key = '${key}' for update`
        );
        const disband = leader.alliance("/disband");
        await expectWaiting('delete from "chat_channels"%', 1);
        const tooLate = late.mark("alliance", 1);
        await expectWaiting(WAITING_FOR_FIRST_MARK, 1);
        await mark.release();

        expect((await disband).statusCode).toBe(200);
        await refused(tooLate, 409, "NOT_IN_ALLIANCE");
        expect(await channelRows(key)).toBe(0);
    });
});

describe("the summary", () => {
    const settings = { world: { postIntervalSeconds: 0 }, alliance: { postIntervalSeconds: 0 } };

    it("says where the base stands in each channel, as its marks do", async () => {
        const server = await serverWith(settings);
        const { players, key } = await threeMembers(server);
        const [leader, member] = players;
        const world = { kind: "world", worldId: (await worldKey(leader)).slice("world:".length) };
        const alliance = channelOf(key.slice("alliance:".length));

        const empty = await member.summary();
        expect(empty.headers["cache-control"]).toBe("no-store");
        expect(empty.json()).toEqual({
            world: { channel: world, lastSeq: 0, unread: 0 },
            alliance: { channel: alliance, lastSeq: 0, unread: 0 },
            direct: null,
            mutedUntil: null,
        });

        for (const text of ["1", "2", "3"]) {
            await posted(leader.post("world", text));
            await posted(leader.post("alliance", text));
        }
        await posted(member.post("alliance", "4, own"));
        const worldMark = await member.mark("world", 1);
        const allianceMark = await member.mark("alliance", 2);
        const summary = (await member.summary()).json<ChatSummary>();
        expect(summary).toEqual({
            world: { channel: world, lastSeq: 3, unread: 2 },
            alliance: { channel: alliance, lastSeq: 4, unread: 1 },
            direct: null,
            mutedUntil: null,
        });
        expect([worldMark.json(), allianceMark.json()]).toEqual([summary.world, summary.alliance]);
    });

    it("has null for a kind that is off, and for the alliance outside one", async () => {
        const server = await serverWith(settings);
        const { players } = await threeMembers(server);
        const [leader, member, other] = players;
        await posted(leader.post("alliance", "Hello"));
        const state = expect.objectContaining({ lastSeq: expect.any(Number) });
        const of = async (on?: FastifyInstance) => (await member.summary(on)).json<ChatSummary>();

        expect(await of()).toEqual({
            world: state,
            alliance: state,
            direct: null,
            mutedUntil: null,
        });
        expect(await of(await serverWith({ alliance: {} }))).toMatchObject({ world: null });
        expect(await of(await serverWith({ world: {} }))).toMatchObject({ alliance: null });
        expect(await of(await serverWith(null))).toEqual({
            world: null,
            alliance: null,
            direct: null,
            mutedUntil: null,
        });

        expect((await leader.alliance("/kick", { baseId: member.id })).statusCode).toBe(200);
        expect(await of()).toEqual({
            world: state,
            alliance: null,
            direct: null,
            mutedUntil: null,
        });
        await refused(
            server.inject({
                method: "GET",
                url: `/bases/${member.id}/chat`,
                headers: other.headers,
            }),
            404,
            "NOT_FOUND"
        );
    });

    it("counts the direct threads with unread messages, and those messages", async () => {
        const server = await serverWith({ direct: { postIntervalSeconds: 0, keep: 200 } });
        const [player, ...others] = await Promise.all(
            Array.from({ length: 4 }, () => foundPlayer(server))
        );
        const [first, second, third] = others;
        const direct = async (base = player, on?: FastifyInstance) =>
            (await base.summary(on)).json<ChatSummary>().direct;
        expect(await direct()).toEqual({ unreadThreads: 0, unread: 0 });

        await fillThread(first, player, 60);
        await fillThread(second, player, 30);
        await posted(player.post(threadWith(third), "Own"));
        expect(await direct()).toEqual({ unreadThreads: 2, unread: 90 });
        expect(await direct(third)).toEqual({ unreadThreads: 1, unread: 1 });
        expect(await direct(first)).toEqual({ unreadThreads: 0, unread: 0 });

        await posted(third.post(threadWith(player), "Hello"));
        await standing(player.mark(threadWith(second), 10));
        expect(await direct()).toEqual({ unreadThreads: 3, unread: 81 });
        // Only what a lower `keep` still shows, and at most 100 together.
        expect(await direct(player, await serverWith({ direct: { keep: 5 } }))).toEqual({
            unreadThreads: 3,
            unread: 11,
        });
        await standing(player.mark(threadWith(second), 30));
        expect(await direct()).toEqual({ unreadThreads: 2, unread: 61 });
        await fillThread(await foundPlayer(server), player, 60);
        expect(await direct()).toEqual({ unreadThreads: 3, unread: 100 });
    });

    it("agrees with the list, the marks and the pages, whatever happens to threads", async () => {
        const KEEPS = [4, 2];
        const servers = await Promise.all(
            KEEPS.map((keep) => serverWith({ direct: { postIntervalSeconds: 0, keep } }))
        );
        const players = await Promise.all(Array.from({ length: 6 }, () => foundPlayer(servers[0])));
        let seed = 453;
        /** A whole number from 0 to below `below`, the same ones in every run. */
        const random = (below: number) => {
            seed = (seed * 48_271) % 2_147_483_647;
            return seed % below;
        };

        /** The threads as they should be: every message ever, and what is no longer stored. */
        type Thread = {
            messages: Array<{ author: Player; removed: boolean }>;
            trimmed: number;
            read: Map<Player, number>;
        };
        const threads = new Map<string, Thread>();
        const deleted = new Set<Player>();
        const threadOf = (one: Player, two: Player) => threads.get(directKey(one, two));
        const shownFrom = ({ messages, trimmed }: Thread, keep: number) =>
            Math.max(trimmed, messages.length - keep) + 1;
        const unreadIn = (thread: Thread, reader: Player, keep: number) =>
            thread.messages.filter(
                ({ author, removed }, index) =>
                    author !== reader &&
                    !removed &&
                    index + 1 >= shownFrom(thread, keep) &&
                    index + 1 > (thread.read.get(reader) ?? 0)
            ).length;

        const steps = {
            async post(player: Player, other: Player) {
                const at = random(2);
                const text = player.post(threadWith(other), "Hello", { on: servers[at] });
                if (deleted.has(other)) {
                    await refused(text, 409, "CANNOT_MESSAGE");
                    return;
                }
                const { seq } = await posted(text);
                const thread = threadOf(player, other) ?? {
                    messages: [],
                    trimmed: 0,
                    read: new Map(),
                };
                threads.set(directKey(player, other), thread);
                thread.messages.push({ author: player, removed: false });
                thread.trimmed = Math.max(thread.trimmed, seq - KEEPS[at]);
                expect(seq).toBe(thread.messages.length);
            },
            async mark(player: Player, other: Player) {
                const at = random(2);
                const thread = threadOf(player, other);
                const lastSeq = thread?.messages.length ?? 0;
                const seq = random(lastSeq + 3);
                const marked = await standing(player.mark(threadWith(other), seq, servers[at]));
                thread?.read.set(
                    player,
                    Math.max(thread.read.get(player) ?? 0, Math.min(seq, lastSeq))
                );
                const unread = thread ? unreadIn(thread, player, KEEPS[at]) : 0;
                expect(marked).toEqual({ lastSeq, unread });
            },
            async remove(player: Player, other: Player) {
                const thread = threadOf(player, other);
                if (!thread) {
                    return;
                }
                const seq = 1 + random(thread.messages.length);
                await database.db.execute(`update chat_messages set removed_at = now()
                    where channel_key = '${directKey(player, other)}' and seq = ${seq}`);
                thread.messages[seq - 1].removed = true;
            },
            async deleteAccount(player: Player) {
                await (
                    await deleteAccount(servers[0], player)
                ).pass;
                deleted.add(player);
                for (const other of deleted) {
                    if (other !== player) {
                        threads.delete(directKey(player, other));
                    }
                }
            },
        };
        /** Checks the player's list and summary, and the pages of its threads with `read`. */
        const agree = async (player: Player, read: Array<Player>, at: number) => {
            const on = servers[at];
            const [{ threads: listed }, summary] = await Promise.all([
                threadsOf(player.threads(null, on)),
                player.summary(on),
            ]);
            const expected = players.flatMap((other) => {
                const thread = other === player ? undefined : threadOf(player, other);
                return thread ? [{ other, thread }] : [];
            });
            const unread = expected.map(({ thread }) => unreadIn(thread, player, KEEPS[at]));

            const byThread = new Map(
                expected.map(({ other, thread }, index) => [
                    other.id,
                    { lastSeq: thread.messages.length, unread: unread[index] },
                ])
            );
            expect(
                new Map(
                    listed.map(({ otherBaseId, lastSeq, unread: count }) => [
                        otherBaseId,
                        { lastSeq, unread: count },
                    ])
                )
            ).toEqual(byThread);
            expect(summary.json<ChatSummary>().direct).toEqual({
                unreadThreads: unread.filter((count) => count > 0).length,
                unread: unread.reduce((sum, count) => sum + count, 0),
            });
            for (const { other, thread } of expected.filter((entry) =>
                read.includes(entry.other)
            )) {
                const shown = await page(player.read(threadWith(other), undefined, on));
                expect(seqs(shown)).toEqual(
                    range(shownFrom(thread, KEEPS[at]), thread.messages.length)
                );
            }
        };

        const STEPS = 300;
        for (let step = 1; step <= STEPS; step += 1) {
            now = addSeconds(now, 1);
            const alive = players.filter((player) => !deleted.has(player));
            const player = alive[random(alive.length)];
            const others = players.filter((other) => other !== player);
            const other = others[random(others.length)];
            const kind = step % (STEPS / 4) === 0 ? "deletion" : random(10);
            if (kind === "deletion") {
                await steps.deleteAccount(player);
            } else if (kind < 5) {
                await steps.post(player, other);
            } else if (kind < 9) {
                await steps.mark(player, other);
            } else {
                await steps.remove(player, other);
            }

            const checks =
                kind === "deletion"
                    ? players.map((reader) => [reader, players] as const)
                    : [[player, [other]] as const, [other, [player]] as const];
            await Promise.all(
                checks
                    .filter(([reader]) => !deleted.has(reader))
                    .map(([reader, read]) => agree(reader, [...read], step % 2))
            );
        }
        expect(deleted.size).toBe(4);
    });
});
