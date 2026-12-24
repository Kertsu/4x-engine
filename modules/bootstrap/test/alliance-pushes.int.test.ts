import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type AllianceInvitesView,
    type JoinRequestsView,
} from "@4x-engine/application";
import { addSeconds, type JoinPolicy } from "@4x-engine/core";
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
const INVITE_SECONDS = 3600;
const TRIGGERS = { "alliance.invite": {}, "alliance.request": {}, "alliance.joined": {} };

let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** With the triggers, ranks that may and may not decide, and no cooldown for joining. */
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

const later = (seconds: number) => addSeconds(now, seconds);

const writeTriggers = (pack: string, triggers: object) =>
    writeFile(join(pack, "notifications.json"), JSON.stringify({ triggers }));

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const path = join(packDir, "base.json");
    const base = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
        path,
        JSON.stringify({
            ...base,
            allianceCooldownSeconds: undefined,
            allianceInviteSeconds: INVITE_SECONDS,
            allianceRanks: [
                { id: "member" },
                { id: "officer", permissions: ["approveRequests", "invite"] },
                { id: "deputy", permissions: ["approveRequests"] },
            ],
            allianceTitles: [],
        })
    );
    await writeTriggers(packDir, TRIGGERS);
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

/** A copy of the test's pack with other triggers, removed when the test ends. */
async function packWith(triggers: object): Promise<string> {
    const pack = await copyPack(packDir);
    onTestFinished(() => rm(pack, { force: true, recursive: true }));
    await writeTriggers(pack, triggers);
    return pack;
}

type ServerOptions = {
    adapter?: FakeNotificationAdapter | null;
    pack?: string;
    connection?: Connection["db"];
};

/** A server on the test's database, with the engine's own triggers. */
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
    const authRateLimits = { requestsPerMinute: 0, newAccountsPerHour: 0 };
    const api = withActionKeys(buildApi(services, { ...TEST_API, authRateLimits }));
    onTestFinished(() => api.close());

    return {
        api,
        services,
        dispatch: () => services.notificationDispatcher!.dispatch(),
        /** What was sent so far, in order. */
        sent: () => (adapter?.sent ?? []).map(({ message }) => message),
    };
}

type Server = ReturnType<typeof startServer>;

/** A player with a base and a phone. */
async function player({ api }: Server): Promise<Player> {
    const founded = await foundPlayer(api);
    const registered = await api.inject({
        method: "PUT",
        url: "/accounts/me/devices/phone",
        headers: founded.headers,
        payload: { platform: "android", token: `token-${founded.id}` },
    });
    expect(registered.statusCode).toBe(200);
    return founded;
}

const players = (server: Server, count: number) =>
    Promise.all(Array.from({ length: count }, () => player(server)));

/** The pushes that wait to be sent, by whose base they are and what they say. */
async function waiting() {
    const { rows } = await database.execute<{
        trigger: string;
        base_id: string;
        due_at: string;
        data: Record<string, string>;
    }>(`
        select trigger, base_id, due_at, data from notification_intents
        where status = 'pending' order by source_key
    `);
    return rows.map(({ trigger, base_id, due_at, data }) => ({
        trigger,
        baseId: base_id,
        dueAt: new Date(due_at),
        data,
    }));
}

/** Carries out a change of `by` on its alliance, which has to work. */
async function must(by: Player, path: string, payload?: object) {
    const answer = await by.post(path, payload);
    expect(answer.statusCode, `${path}: ${answer.body}`).toBeLessThan(300);
    return answer;
}

const invite = (by: Player, target: Player) => must(by, "/sent-invites", { baseId: target.id });

async function setPolicy(by: Player, joinPolicy: JoinPolicy) {
    const answer = await by.send("PATCH", "/join-settings", { joinPolicy });
    expect(answer.statusCode, answer.body).toBe(200);
}

async function deleteAccount({ services }: Server, { accountId }: Player) {
    await services.accountDeletions.schedule(accountId);
    now = later(60);
    expect(await services.accountDeletions.deleteDue()).toMatchObject({ deletedAccounts: 1 });
}

const invitePush = (target: Player, by: Player, allianceId: string, sentAt = now) => ({
    trigger: "alliance.invite",
    baseId: target.id,
    dueAt: sentAt,
    data: {
        allianceId,
        byBaseId: by.id,
        expiresAt: addSeconds(sentAt, INVITE_SECONDS).toISOString(),
    },
});

/** Every way an invite ends but by its time, and whether another alliance's of the base stays. */
type InviteEnd = {
    way: string;
    end: (invited: Player, leader: Player, server: Server, allianceId: string) => Promise<unknown>;
    othersStay: boolean;
};

const INVITE_ENDS: Array<InviteEnd> = [
    {
        way: "the base declines it",
        end: (invited, _leader, _server, allianceId) =>
            must(invited, "/invites/decline", { allianceId }),
        othersStay: true,
    },
    {
        way: "the alliance revokes it",
        end: (invited, leader) => must(leader, "/sent-invites/revoke", { baseId: invited.id }),
        othersStay: true,
    },
    {
        way: "the leader disbands the alliance",
        end: (_invited, leader) => must(leader, "/disband"),
        othersStay: true,
    },
    {
        way: "the last member leaves",
        end: (_invited, leader) => must(leader, "/leave"),
        othersStay: true,
    },
    {
        way: "the last member's account is deleted",
        end: (_invited, leader, server) => deleteAccount(server, leader),
        othersStay: true,
    },
    {
        way: "the base accepts it",
        end: (invited, _leader, _server, allianceId) =>
            must(invited, "/invites/accept", { allianceId }),
        othersStay: false,
    },
    {
        way: "the base joins an open alliance",
        end: async (invited, _leader, server) => {
            const other = await player(server);
            const allianceId = await allianceOf(other);
            await setPolicy(other, "open");
            await must(invited, "/join", { allianceId });
        },
        othersStay: false,
    },
    {
        way: "another alliance approves the base's request",
        end: async (invited, _leader, server) => {
            const other = await player(server);
            await must(invited, "/request", { allianceId: await allianceOf(other) });
            await must(other, "/approve", { baseId: invited.id });
        },
        othersStay: false,
    },
    {
        way: "the base founds an alliance",
        end: (invited) => allianceOf(invited),
        othersStay: false,
    },
    {
        way: "the base's account is deleted",
        end: (invited, _leader, server) => deleteAccount(server, invited),
        othersStay: false,
    },
];

const pushesOf = async (wanted: string) =>
    (await waiting()).filter(({ trigger }) => trigger === wanted);

const invitePushes = () => pushesOf("alliance.invite");
const requestPushes = () => pushesOf("alliance.request");
const joinPushes = () => pushesOf("alliance.joined");

describe("a push of an invite", () => {
    it("goes to the invited base alone, at once, and says what its list of invites does", async () => {
        const server = startServer();
        const [leader, member, target] = await players(server, 3);
        const allianceId = await allianceOf(leader, member);

        await invite(leader, target);

        const push = invitePush(target, leader, allianceId);
        expect(await invitePushes()).toEqual([push]);
        await server.dispatch();
        const sent = server.sent().filter(({ type }) => type === "alliance.invite");
        expect(sent).toMatchObject([{ baseId: target.id, data: push.data }]);
        const { invites } = (await target.get("/invites")).json<AllianceInvitesView>();
        expect(invites).toMatchObject([push.data]);
    });

    it("is one for each alliance, the newest that it sent", async () => {
        const server = startServer();
        const [one, officer, two, target] = await players(server, 4);
        const first = await allianceOf(one, officer);
        await must(one, "/rank", { baseId: officer.id, rankId: "officer" });
        const second = await allianceOf(two);
        await invite(one, target);
        await invite(two, target);
        const sentAt = now;
        now = later(10);

        await invite(officer, target);

        const pushes = await invitePushes();
        expect(pushes).toHaveLength(2);
        expect(pushes).toEqual(
            expect.arrayContaining([
                invitePush(target, officer, first),
                invitePush(target, two, second, sentAt),
            ])
        );
    });

    it.each(INVITE_ENDS)("is taken back when $way", async ({ end, othersStay }) => {
        const server = startServer();
        const [leader, other, target, second] = await players(server, 4);
        const allianceId = await allianceOf(leader);
        const otherId = await allianceOf(other);
        const kept = invitePush(target, other, otherId);
        await invite(leader, target);
        await invite(other, target);
        await invite(other, second);

        await end(target, leader, server, allianceId);

        const left = (await invitePushes()).filter(({ baseId }) => baseId === target.id);
        expect(left).toEqual(othersStay ? [kept] : []);
        expect((await invitePushes()).filter(({ baseId }) => baseId === second.id)).toHaveLength(1);
    });

    it("stays when the member who sent it leaves, as the invite does", async () => {
        const server = startServer();
        const [leader, officer, target] = await players(server, 3);
        const allianceId = await allianceOf(leader, officer);
        await must(leader, "/rank", { baseId: officer.id, rankId: "officer" });
        await invite(officer, target);

        await must(officer, "/leave");

        expect(await invitePushes()).toEqual([invitePush(target, officer, allianceId)]);
    });

    it("isn't sent once the invite has expired, as after a time without a server", async () => {
        const server = startServer();
        const [leader, inTime, late] = await players(server, 3);
        await allianceOf(leader);
        await invite(leader, late);
        now = later(1);
        await invite(leader, inTime);

        now = later(INVITE_SECONDS - 1);
        expect(await server.dispatch()).toMatchObject({ sent: 1, skipped: 1 });

        expect(server.sent()).toMatchObject([{ type: "alliance.invite", baseId: inTime.id }]);
        expect(await waiting()).toEqual([]);
    });

    it("isn't sent when the invite expires while the push waits for its window's end", async () => {
        const collapseSeconds = 2 * INVITE_SECONDS;
        const pack = await packWith({ "alliance.invite": { collapseSeconds } });
        const server = startServer({ pack });
        const [leader, target] = await players(server, 2);
        await allianceOf(leader);
        await invite(leader, target);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        now = later(60);
        await invite(leader, target);
        expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });

        now = later(collapseSeconds);
        expect(await server.dispatch()).toMatchObject({ sent: 0, skipped: 1 });
    });
});

const joinPush = (joined: Player, allianceId: string) => ({
    trigger: "alliance.joined",
    baseId: joined.id,
    dueAt: now,
    data: { allianceId },
});

const requestPush = (approver: Player, asker: Player, allianceId: string) => ({
    trigger: "alliance.request",
    baseId: approver.id,
    dueAt: now,
    data: { allianceId, requesterBaseId: asker.id },
});

type Push = Awaited<ReturnType<typeof waiting>>[number];
const inOrder = (pushes: ReadonlyArray<Push>) =>
    pushes.map((push) => JSON.stringify(push)).toSorted();

/** Every way a request ends: whose request it is, the leader it asked, and that alliance. */
const REQUEST_ENDS: Array<{
    way: string;
    end: (asker: Player, leader: Player, server: Server, allianceId: string) => Promise<unknown>;
    /** Whether the alliance's other requests go too. */
    all?: true;
}> = [
    {
        way: "the base cancels it",
        end: async (asker) => {
            expect((await asker.send("DELETE", "/request")).statusCode).toBe(200);
        },
    },
    {
        way: "a member approves it",
        end: (asker, leader) => must(leader, "/approve", { baseId: asker.id }),
    },
    {
        way: "a member rejects it",
        end: (asker, leader) => must(leader, "/reject", { baseId: asker.id }),
    },
    {
        way: "the base joins it, once it is open",
        end: async (asker, leader, _server, allianceId) => {
            await setPolicy(leader, "open");
            await must(asker, "/join", { allianceId });
        },
    },
    {
        way: "the base joins another that is open",
        end: async (asker, _leader, server) => {
            const other = await player(server);
            const allianceId = await allianceOf(other);
            await setPolicy(other, "open");
            await must(asker, "/join", { allianceId });
        },
    },
    {
        way: "the base accepts an invite of another",
        end: async (asker, _leader, server) => {
            const other = await player(server);
            const allianceId = await allianceOf(other);
            await invite(other, asker);
            await must(asker, "/invites/accept", { allianceId });
        },
    },
    { way: "the base founds an alliance", end: (asker) => allianceOf(asker) },
    {
        way: "the base's account is deleted",
        end: (asker, _leader, server) => deleteAccount(server, asker),
    },
    { way: "the alliance closes", end: (_asker, leader) => setPolicy(leader, "closed"), all: true },
    {
        way: "the leader disbands the alliance",
        end: (_asker, leader) => must(leader, "/disband"),
        all: true,
    },
];

/** Every way a member stops having a say in requests, and stays or goes. */
const APPROVER_ENDS: Array<{
    way: string;
    end: (officer: Player, leader: Player, server: Server) => Promise<unknown>;
}> = [
    {
        way: "gets a rank that may not approve",
        end: (officer, leader) => must(leader, "/rank", { baseId: officer.id, rankId: "member" }),
    },
    { way: "leaves", end: (officer) => must(officer, "/leave") },
    {
        way: "is kicked",
        end: (officer, leader) => must(leader, "/kick", { baseId: officer.id }),
    },
    {
        way: "is deleted with its account",
        end: (officer, _leader, server) => deleteAccount(server, officer),
    },
];

/** An alliance of a leader, an officer who may approve and a member who may not. */
async function allianceWithRanks(server: Server) {
    const [leader, officer, member] = await players(server, 3);
    const allianceId = await allianceOf(leader, officer, member);
    await must(leader, "/rank", { baseId: officer.id, rankId: "officer" });
    expect(await requestPushes()).toEqual([]);
    return { leader, officer, member, allianceId };
}

describe("a push of a request", () => {
    it("goes to each member who may approve it, at once, and says what their list does", async () => {
        const server = startServer();
        const { leader, officer, allianceId } = await allianceWithRanks(server);
        const asker = await player(server);
        await server.dispatch();
        const before = server.sent().length;

        await must(asker, "/request", { allianceId });

        const pushes = [leader, officer].map((to) => requestPush(to, asker, allianceId));
        expect(inOrder(await requestPushes())).toEqual(inOrder(pushes));
        expect(await server.dispatch()).toMatchObject({ sent: 2 });
        const sent = server.sent().slice(before);
        expect(sent.map(({ baseId }) => baseId).toSorted()).toEqual(
            [leader.id, officer.id].toSorted()
        );
        const { requests } = (await officer.get("/requests")).json<JoinRequestsView>();
        expect(requests).toMatchObject([
            { allianceId: sent[0].data.allianceId, baseId: sent[0].data.requesterBaseId },
        ]);
    });

    it.each(REQUEST_ENDS)("is taken back when $way", async ({ end, all }) => {
        const server = startServer();
        const { leader, officer, allianceId } = await allianceWithRanks(server);
        const [asker, second] = await players(server, 2);
        await must(asker, "/request", { allianceId });
        await must(second, "/request", { allianceId });
        const kept = [leader, officer].map((to) => requestPush(to, second, allianceId));

        await end(asker, leader, server, allianceId);

        expect(inOrder(await requestPushes())).toEqual(all ? [] : inOrder(kept));
    });

    it("moves to the members of another alliance with the request, and isn't asked for twice", async () => {
        const server = startServer();
        const { allianceId } = await allianceWithRanks(server);
        const [other, asker] = await players(server, 2);
        const otherId = await allianceOf(other);
        await must(asker, "/request", { allianceId });

        await must(asker, "/request", { allianceId: otherId });

        const moved = [requestPush(other, asker, otherId)];
        expect(await requestPushes()).toEqual(moved);
        now = later(10);
        await must(asker, "/request", { allianceId: otherId });
        expect(await requestPushes()).toEqual([{ ...moved[0], dueAt: START }]);
        // Nor once it was sent: nothing is new.
        await server.dispatch();
        await must(asker, "/request", { allianceId: otherId });
        expect(await requestPushes()).toEqual([]);
    });

    it.each(APPROVER_ENDS)("is taken back from a member who $way", async ({ end }) => {
        const server = startServer();
        const { leader, officer, allianceId } = await allianceWithRanks(server);
        const askers = await players(server, 2);
        for (const asker of askers) {
            await must(asker, "/request", { allianceId });
        }
        const kept = askers.map((asker) => requestPush(leader, asker, allianceId));

        await end(officer, leader, server);

        expect(inOrder(await requestPushes())).toEqual(inOrder(kept));
    });

    it("is taken back from a leader who hands over or leaves, and its successor gets none", async () => {
        const server = startServer();
        const { leader, officer, member, allianceId } = await allianceWithRanks(server);
        const asker = await player(server);
        await must(asker, "/request", { allianceId });
        const ofOfficer = requestPush(officer, asker, allianceId);

        // The old leader takes the new one's rank, which may not approve.
        await must(leader, "/leader", { baseId: member.id });
        expect(await requestPushes()).toEqual([ofOfficer]);
        // Nor when it may again.
        await must(member, "/rank", { baseId: leader.id, rankId: "deputy" });
        expect(await requestPushes()).toEqual([ofOfficer]);
        // The officer leads now, and could approve before.
        await must(member, "/leave");
        expect(await requestPushes()).toEqual([ofOfficer]);
        await must(officer, "/leave");

        expect(await requestPushes()).toEqual([]);
    });

    it("stays with an officer who leads now or gets another rank that may approve", async () => {
        const server = startServer();
        const { leader, officer, allianceId } = await allianceWithRanks(server);
        const asker = await player(server);
        await must(asker, "/request", { allianceId });
        const both = [leader, officer].map((to) => requestPush(to, asker, allianceId));

        await must(leader, "/rank", { baseId: officer.id, rankId: "deputy" });
        await must(leader, "/leader", { baseId: officer.id });

        expect(inOrder(await requestPushes())).toEqual(inOrder(both));
    });
});

describe("a push of a join", () => {
    it("goes to a base whose request a member approved, and says what it sees", async () => {
        const server = startServer();
        const [leader, member, asker] = await players(server, 3);
        const allianceId = await allianceOf(leader, member);
        await server.dispatch();
        const before = server.sent().length;

        await must(asker, "/request", { allianceId });
        expect(await joinPushes()).toEqual([]);
        await must(leader, "/approve", { baseId: asker.id });

        expect(await joinPushes()).toEqual([joinPush(asker, allianceId)]);
        await server.dispatch();
        const sent = server.sent().slice(before);
        expect(sent.filter(({ type }) => type === "alliance.joined")).toMatchObject([
            { baseId: asker.id, data: { allianceId } },
        ]);
        expect((await asker.get()).json()).toMatchObject({ alliance: { id: allianceId } });
    });

    it("isn't asked for by a base that comes in by itself", async () => {
        const server = startServer();
        const [founder, joiner, invited] = await players(server, 3);
        const allianceId = await allianceOf(founder);
        await setPolicy(founder, "open");
        await invite(founder, invited);

        // Also when it had asked, and then didn't wait for the answer.
        await must(joiner, "/request", { allianceId });
        await must(joiner, "/join", { allianceId });
        await must(invited, "/request", { allianceId });
        await must(invited, "/invites/accept", { allianceId });

        expect(await joinPushes()).toEqual([]);
    });

    it.each<{ way: string; end: (joined: Player, leader: Player) => Promise<unknown> }>([
        { way: "leaves", end: (joined) => must(joined, "/leave") },
        { way: "is kicked", end: (joined, leader) => must(leader, "/kick", { baseId: joined.id }) },
        { way: "loses it to a disband", end: (_joined, leader) => must(leader, "/disband") },
    ])("is taken back when the base $way", async ({ end }) => {
        const server = startServer();
        const [leader, joined, otherLeader, other] = await players(server, 4);
        await allianceOf(leader, joined);
        const otherId = await allianceOf(otherLeader, other);
        expect(await joinPushes()).toHaveLength(2);

        await end(joined, leader);

        expect(await joinPushes()).toEqual([joinPush(other, otherId)]);
    });
});

/** A server with one connection, and how many queries a piece of work makes on it. */
async function countingServer(options: ServerOptions) {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();

    return {
        server: startServer({ ...options, connection }),
        count: async (work: () => Promise<unknown>) => {
            queries.mockClear();
            await work();
            return queries.mock.calls.length;
        },
    };
}

/** The queries of each alliance action, with so many officers who may approve a request. */
async function queriesOf(options: ServerOptions, officers = 2): Promise<Record<string, number>> {
    const { server, count } = await countingServer(options);
    const [leader, asker, other, ...others] = await players(server, 3 + officers);
    const allianceId = await allianceOf(leader, ...others);
    for (const { id } of others) {
        await must(leader, "/rank", { baseId: id, rankId: "deputy" });
    }
    const otherId = await allianceOf(other);
    const post = (by: Player, path: string, payload?: object) =>
        count(() => must(by, path, payload));
    const ask = (id: string) => post(asker, "/request", { allianceId: id });
    const [deputy] = others;

    return {
        invite: await post(leader, "/sent-invites", { baseId: asker.id }),
        revoke: await post(leader, "/sent-invites/revoke", { baseId: asker.id }),
        inviteAgain: await post(leader, "/sent-invites", { baseId: asker.id }),
        decline: await post(asker, "/invites/decline", { allianceId }),
        request: await ask(allianceId),
        requestAgain: await ask(allianceId),
        requestAnother: await ask(otherId),
        cancel: await count(() => asker.send("DELETE", "/request")),
        requestToReject: await ask(allianceId),
        reject: await post(leader, "/reject", { baseId: asker.id }),
        requestToRank: await ask(allianceId),
        rank: await post(leader, "/rank", { baseId: deputy.id, rankId: "member" }),
        title: await post(leader, "/title", { baseId: deputy.id, titleId: null }),
        close: await count(() => setPolicy(leader, "closed")),
        reopen: await count(() => setPolicy(leader, "request")),
        requestToApprove: await ask(allianceId),
        approve: await post(leader, "/approve", { baseId: asker.id }),
        kick: await post(leader, "/kick", { baseId: asker.id }),
        leave: await post(deputy, "/leave"),
        inviteToAccept: await post(leader, "/sent-invites", { baseId: asker.id }),
        accept: await post(asker, "/invites/accept", { allianceId }),
        disband: await post(leader, "/disband"),
        found: await count(() => allianceOf(asker)),
    };
}

it("costs no query when it is off by the pack, or without an adapter", async () => {
    const without = await queriesOf({ adapter: null });
    expect(await queriesOf({ pack: await packWith({}) })).toEqual(without);

    const on = await queriesOf({});
    const more = Object.fromEntries(
        Object.entries(on).map(([action, queries]) => [action, queries - without[action]])
    );
    // Asking: who gets it, and the push. Taking back: the pushes ended, and their rows deleted as
    // none was sent; several are locked in their order first. What ends one request reads the
    // members first, and what ends one member's say the requests.
    expect(more).toEqual({
        invite: 2,
        revoke: 2,
        inviteAgain: 2,
        decline: 2,
        request: 2,
        requestAgain: 0,
        requestAnother: 6,
        cancel: 3,
        requestToReject: 2,
        reject: 4,
        requestToRank: 2,
        rank: 3,
        title: 0,
        close: 3,
        reopen: 0,
        requestToApprove: 2,
        approve: 6,
        kick: 3,
        leave: 3,
        inviteToAccept: 2,
        accept: 2,
        disband: 3,
        found: 0,
    });
    expect(await queriesOf({}, 12)).toEqual(on);
});

/** The members of each alliance who may approve now, and the requests and invites that wait. */
async function allianceState() {
    const { rows } = await database.execute<{ id: string }>("select id from alliances");
    const alliances = await new PgUnitOfWork(database).run(async (repositories) => {
        const found = [];
        for (const { id } of rows) {
            found.push((await repositories.alliances.findById(id))!);
        }
        return found;
    });
    const approvers = alliances.flatMap(({ id, leaderBaseId, members }) =>
        members
            .filter(
                ({ baseId, rankId }) =>
                    baseId === leaderBaseId || rankId === "officer" || rankId === "deputy"
            )
            .map(({ baseId }) => ({ allianceId: id, baseId }))
    );
    const requests = (
        await database.execute<{ alliance_id: string; base_id: string }>(
            "select alliance_id, base_id from alliance_join_requests"
        )
    ).rows;
    const invites = (
        await database.execute<{ alliance_id: string; base_id: string; by_base_id: string }>(
            "select alliance_id, base_id, by_base_id from alliance_invites"
        )
    ).rows;

    return {
        alliances,
        asked: requests.map(({ alliance_id, base_id }) => ({
            allianceId: alliance_id,
            baseId: base_id,
        })),
        invited: invites.map(({ alliance_id, base_id }) => ({
            allianceId: alliance_id,
            baseId: base_id,
        })),
        /** Each member who may approve, with each request it may. */
        mayApprove: requests.flatMap(({ alliance_id, base_id }) =>
            approvers
                .filter(({ allianceId }) => allianceId === alliance_id)
                .map(({ baseId }) => `${alliance_id} asked by ${base_id} tells ${baseId}`)
        ),
        requests: new Set(
            requests.map(({ alliance_id, base_id }) => `${alliance_id} asked by ${base_id}`)
        ),
        invites: invites
            .map(({ alliance_id, base_id, by_base_id }) =>
                [alliance_id, "invites", base_id, "by", by_base_id].join(" ")
            )
            .toSorted(),
    };
}

/** The pushes of invites and of requests that wait, in the words of `allianceState`. */
async function pushedState() {
    return {
        invites: (await invitePushes())
            .map(({ baseId, data }) =>
                [data.allianceId, "invites", baseId, "by", data.byBaseId].join(" ")
            )
            .toSorted(),
        requests: (await requestPushes()).map(
            ({ baseId, data }) =>
                `${data.allianceId} asked by ${data.requesterBaseId} tells ${baseId}`
        ),
    };
}

it("keeps exactly the pushes of the invites and requests that wait, whatever is done", async () => {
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

    const servers = [startServer(), startServer()];
    const everyone = await players(servers[0], 7);
    let before = await allianceState();
    const done = new Set<string>();
    const ownAlliance = (by: Player) =>
        before.alliances.find(({ members }) => members.some(({ baseId }) => baseId === by.id));
    // Targets that fit as the round starts: there may be none, and others may be faster.
    const nobody = crypto.randomUUID();
    const anyAlliance = () => pick(before.alliances)?.id ?? nobody;
    const invitedBy = (by: Player) =>
        pick(before.invited.filter(({ baseId }) => baseId === by.id))?.allianceId ?? nobody;
    const fellow = (by: Player) =>
        pick(ownAlliance(by)?.members.filter(({ baseId }) => baseId !== by.id) ?? [])?.baseId ??
        nobody;
    const among = (rows: typeof before.asked, by: Player) =>
        pick(rows.filter(({ allianceId }) => allianceId === ownAlliance(by)?.id))?.baseId ?? nobody;
    const outsider = () =>
        pick(everyone.filter((candidate) => !ownAlliance(candidate)))?.id ?? nobody;

    type Action = [method: "POST" | "DELETE" | "PATCH", path: string, (by: Player) => object];
    const outside: Array<Action> = [
        ["POST", "/request", () => ({ allianceId: anyAlliance() })],
        ["POST", "/request", () => ({ allianceId: anyAlliance() })],
        ["DELETE", "/request", () => ({})],
        ["POST", "/join", () => ({ allianceId: anyAlliance() })],
        ["POST", "/invites/accept", (by) => ({ allianceId: invitedBy(by) })],
        ["POST", "/invites/decline", (by) => ({ allianceId: invitedBy(by) })],
    ];
    const found: Action = ["POST", "", () => ({ name: `A ${crypto.randomUUID().slice(0, 8)}` })];
    const rankId = () => pick(["member", "officer", "deputy"]);
    const joinPolicy = () => pick(["open", "request", "request", "closed"]);
    const inside: Array<Action> = [
        ["POST", "/approve", (by) => ({ baseId: among(before.asked, by) })],
        ["POST", "/reject", (by) => ({ baseId: among(before.asked, by) })],
        ["POST", "/sent-invites", () => ({ baseId: outsider() })],
        ["POST", "/sent-invites", () => ({ baseId: outsider() })],
        ["POST", "/sent-invites/revoke", (by) => ({ baseId: among(before.invited, by) })],
        ["POST", "/rank", (by) => ({ baseId: fellow(by), rankId: rankId() })],
        ["POST", "/rank", (by) => ({ baseId: fellow(by), rankId: rankId() })],
        ["POST", "/leader", (by) => ({ baseId: fellow(by) })],
        ["POST", "/kick", (by) => ({ baseId: fellow(by) })],
        ["POST", "/leave", () => ({})],
        ["POST", "/disband", () => ({})],
        ["PATCH", "/join-settings", () => ({ joinPolicy: joinPolicy() })],
    ];
    /** One action of the player that fits whether it is in an alliance. Many are refused. */
    const act = async (by: Player) => {
        const fromOutside = before.alliances.length < 3 ? [found, ...outside] : outside;
        const [method, path, payload] = pick(ownAlliance(by) ? inside : fromOutside);
        const answer = await by.send(method, path, payload(by), pick(servers).api);
        const { statusCode, body } = answer;
        expect([200, 201, 204, 400, 404, 409], `seed ${seed}, ${path}: ${body}`).toContain(
            statusCode
        );
        if (statusCode < 300) {
            done.add(`${method} ${path}`);
        }
    };

    /** Whom each request was told, of those that could approve it ever since. */
    let told = new Set<string>();
    for (let round = 0; round < 200; round += 1) {
        const together = round % 4 === 3;
        await (together ? Promise.all(everyone.map(act)) : act(pick(everyone)));

        const after = await allianceState();
        const pushed = await pushedState();
        expect(pushed.invites, `seed ${seed}`).toEqual(after.invites);
        if (together) {
            // In which order they came isn't known, so nor is who could approve all along.
            expect(after.mayApprove, `seed ${seed}`).toEqual(
                expect.arrayContaining(pushed.requests)
            );
            told = new Set(pushed.requests);
        } else {
            const isNew = (pair: string) => !before.requests.has(pair.split(" tells ")[0]);
            told = new Set(after.mayApprove.filter((pair) => told.has(pair) || isNew(pair)));
            expect(pushed.requests.toSorted(), `seed ${seed}`).toEqual([...told].toSorted());
        }
        before = after;
        now = later(1);
    }
    // Of 16 kinds. Each has a test of its own above, so this one needn't meet them all.
    expect(done.size, `seed ${seed}: ${[...done].join()}`).toBeGreaterThan(8);
}, 180_000);

/** The pushes that wait when an alliance disbands, and the queries of that. */
async function disband(officers: number, askers: number) {
    const { server, count } = await countingServer({});
    const [leader, ...others] = await players(server, 1 + officers);
    const allianceId = await allianceOf(leader, ...others);
    for (const { id } of others) {
        await must(leader, "/rank", { baseId: id, rankId: "deputy" });
    }
    const outside = await players(server, askers);
    for (const asker of outside) {
        await must(asker, "/request", { allianceId });
        await invite(leader, asker);
    }
    const pushes = (await waiting()).length;
    const queries = await count(() => must(leader, "/disband"));
    expect(await waiting()).toEqual([]);
    return { pushes, queries };
}

it("disbands with hundreds of pushes waiting in as many queries as with a few", async () => {
    const few = await disband(1, 2);
    const many = await disband(9, 45);

    // Of each request to each who may approve, of each invite, and of each join.
    expect(few.pushes).toBe(2 * 2 + 2 + 1);
    expect(many.pushes).toBe(10 * 45 + 45 + 9);
    expect(many.queries).toBe(few.queries);
});
