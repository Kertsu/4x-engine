import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus, type AllianceInvitesView } from "@4x-engine/application";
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
const TRIGGERS = { "alliance.invite": {}, "alliance.joined": {} };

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
    const api = withActionKeys(buildApi(services, TEST_API));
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
