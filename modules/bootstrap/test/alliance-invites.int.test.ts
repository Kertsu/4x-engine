import { rm } from "node:fs/promises";

import {
    DomainEventBus,
    type AllianceInviteEnded,
    type AllianceInviteSent,
    type AllianceInvitesView,
    type AllianceInviteView,
    type AllianceView,
} from "@4x-engine/application";
import { addSeconds, KEPT_REPEATED_REPORTS, type JoinPolicy } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { allianceOf, foundPlayer, memberIds, type Player } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock, inAllianceLockOrder, inBaseLockOrder } from "./postgres-locks.js";
import { pruneHiddenReports } from "./report-pruning.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SIZE = 4;
const INVITE_SECONDS = 3600;
const INVITE_LIMIT = 3;
/** Longer than servers' clocks may differ, so that a deletion asked for before it is due. */
const DELETION_SECONDS = 10;

const RANKS = [
    { id: "member" },
    { id: "elder", cap: 1 },
    { id: "officer", permissions: ["invite", "kick"] },
];

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** Where `app` runs. */
let appUrl: string;
let database: Connection["db"];
let app: FastifyInstance;
let sent: Array<AllianceInviteSent>;
let ended: Array<AllianceInviteEnded>;

/** A server for a pack with these settings in base.json. */
async function startApp(
    databaseUrl: string,
    base: object,
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const directory = await createPack({
        resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
        buildings: [],
        base,
    });
    try {
        return await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            maintenanceToken: "maintenance",
            accountDeletionGraceDays: 0,
            clock: { now: () => now },
            ...config,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

const settings = {
    allianceSize: SIZE,
    allianceInviteSeconds: INVITE_SECONDS,
    allianceInviteLimit: INVITE_LIMIT,
    allianceRanks: RANKS,
};

beforeAll(async () => {
    postgres = await startPostgres();
    appUrl = await postgres.createDatabase();
    const domainEvents = new DomainEventBus(() => {});
    domainEvents.listen("alliance.invite-sent", ({ payload }) => void sent.push(payload));
    domainEvents.listen("alliance.invite-ended", ({ payload }) => void ended.push(payload));
    app = await startApp(appUrl, settings, { domainEvents });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

beforeEach(() => {
    database = connectForTest(appUrl);
    sent = [];
    ended = [];
});

const players = (count: number, on = app) =>
    Promise.all(Array.from({ length: count }, () => foundPlayer(on)));

const invite = (by: Player, target: Player, rankId?: string) =>
    by.post("/sent-invites", { baseId: target.id, ...(rankId && { rankId }) });

const accept = (player: Player, allianceId: string) =>
    player.post("/invites/accept", { allianceId });

const decline = (player: Player, allianceId: string) =>
    player.post("/invites/decline", { allianceId });

const revoke = (by: Player, target: Player) =>
    by.post("/sent-invites/revoke", { baseId: target.id });

const setPolicy = (player: Player, joinPolicy: JoinPolicy) =>
    player.send("PATCH", "/join-settings", { joinPolicy });

/** Sends an invite that has to work. */
async function invited(by: Player, target: Player, rankId?: string): Promise<AllianceInviteView> {
    const answer = await invite(by, target, rankId);
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json<AllianceInviteView>();
}

const invitesOf = async (player: Player) =>
    (await player.get("/invites")).json<AllianceInvitesView>().invites;

const sentInvitesOf = async (member: Player) =>
    (await member.get("/sent-invites")).json<AllianceInvitesView>().invites;

/** The bases with a row of the alliance, also of an expired invite. */
const rowsOf = async (allianceId: string) =>
    (await database.select().from(schema.allianceInvites))
        .filter((row) => row.allianceId === allianceId)
        .map(({ baseId }) => baseId);

const allianceIdOf = async (player: Player) =>
    (await player.get()).json<{ alliance: AllianceView | null }>().alliance?.id ?? null;

const rankIn = (alliance: AllianceView, player: Player) =>
    alliance.members.find(({ baseId }) => baseId === player.id)?.rankId;

/** Asks for the account's deletion, and makes it due. */
async function letDeletionComeDue(player: Player) {
    const asked = await app.inject({
        method: "POST",
        url: "/accounts/me/deletion",
        headers: player.headers,
    });
    expect(asked.statusCode, asked.body).toBe(201);
    now = addSeconds(now, DELETION_SECONDS);
}

const prune = (on = app) =>
    on.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

/** Runs maintenance, which has to carry out one deletion. */
async function deleteOne() {
    const answer = await prune();
    expect(answer.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
}

/** Sends a change twice with one key: the second gets the first one's answer. */
async function twice(player: Player, path: string, payload: object) {
    const key = crypto.randomUUID();
    const send = () =>
        app.inject({
            method: "POST",
            url: `/bases/${player.id}/alliance${path}`,
            headers: { ...player.headers, "idempotency-key": key },
            payload,
        });
    const [first, second] = [await send(), await send()];
    expect(first.statusCode, first.body).toBeLessThan(300);
    expect(second.statusCode).toBe(first.statusCode);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.body).toBe(first.body);
}

const foundOwn = (player: Player) => () =>
    player.post("", { name: `Own ${crypto.randomUUID().slice(0, 8)}` });

/** Enough for a second page, with several invites at each moment. */
const LISTED = 70;
const listedAt = (index: number) => addSeconds(now, -Math.floor(index / 4));

async function readAll(player: Player, path: string) {
    const pages: Array<Array<AllianceInviteView>> = [];
    let next: string | null = "";
    while (next !== null) {
        const query = next === "" ? "" : `?after=${encodeURIComponent(next)}`;
        const page = (await player.get(path + query)).json<AllianceInvitesView>();
        pages.push(page.invites);
        next = page.next;
    }
    return pages;
}

describe("sending an invite", () => {
    it("lists it for the base and for every member, and reports it to the base", async () => {
        const [leader, member, target] = await players(3);
        const allianceId = await allianceOf(leader, member);

        const answer = await invite(leader, target, "elder");

        const expiresAt = addSeconds(now, INVITE_SECONDS);
        const expected = {
            allianceId,
            baseId: target.id,
            byBaseId: leader.id,
            rankId: "elder",
            invitedAt: now.toISOString(),
            expiresAt: expiresAt.toISOString(),
        };
        expect(answer.statusCode).toBe(201);
        expect(answer.json()).toEqual(expected);
        expect((await target.get("/invites")).json()).toEqual({ invites: [expected], next: null });
        expect(await sentInvitesOf(member)).toEqual([expected]);
        expect(await target.reports("alliance.invited")).toEqual([
            {
                id: expect.any(String),
                type: "alliance.invited",
                at: now.toISOString(),
                payload: {
                    allianceId,
                    byBaseId: leader.id,
                    rankId: "elder",
                    expiresAt: expiresAt.toISOString(),
                },
                read: false,
            },
        ]);
        expect(sent).toEqual([
            {
                allianceId,
                baseId: target.id,
                byBaseId: leader.id,
                at: now,
                expiresAt,
                renewed: false,
            },
        ]);
        expect((await target.get("/sent-invites")).json().error).toBe("NOT_IN_ALLIANCE");
    });

    it("takes the leader or a rank with invite, and lower ranks than one's own", async () => {
        const [leader, officer, member, target, outsider] = await players(5);
        await allianceOf(leader, officer, member);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        const refusal = async (by: Player, rankId?: string) => {
            const answer = await invite(by, target, rankId);
            return [answer.statusCode, answer.json().error];
        };

        expect(await refusal(member)).toEqual([409, "NOT_PERMITTED"]);
        expect(await refusal(outsider)).toEqual([409, "NOT_IN_ALLIANCE"]);
        expect(await refusal(officer, "officer")).toEqual([409, "NOT_PERMITTED"]);
        expect(await refusal(officer, "nope")).toEqual([400, "UNKNOWN_RANK"]);
        expect(await invitesOf(target)).toEqual([]);

        expect((await invited(officer, target)).rankId).toBe("member");
        expect((await invited(officer, target, "elder")).rankId).toBe("elder");
        expect((await invited(leader, target, "officer")).rankId).toBe("officer");
    });

    it("needs a base of the same world that is in no alliance", async () => {
        const [leader, member, target, other] = await players(4);
        await allianceOf(leader, member);
        await allianceOf(other);
        const errorFor = async (baseId: string) =>
            (await leader.post("/sent-invites", { baseId })).json().error;

        expect(await errorFor(crypto.randomUUID())).toBe("UNKNOWN_BASE");
        for (const taken of [leader, member, other]) {
            expect(await errorFor(taken.id)).toBe("ALREADY_IN_ALLIANCE");
        }

        // A base as it would be in another world.
        const [world] = await database.select().from(schema.worlds);
        const elsewhere = { ...world, id: crypto.randomUUID(), number: 1_000_000, name: "Far" };
        await database.insert(schema.worlds).values(elsewhere);
        await database.execute(
            `update bases set home_world_id = '${elsewhere.id}' where id = '${target.id}'`
        );
        expect(await errorFor(target.id)).toBe("WRONG_WORLD");
        expect(await target.reports("alliance.invited")).toEqual([]);
    });

    it("again replaces the one that waits, and its report", async () => {
        const [leader, officer, target] = await players(3);
        const allianceId = await allianceOf(leader, officer);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        await invited(leader, target, "elder");
        now = addSeconds(now, INVITE_SECONDS - 1);

        const renewed = await invited(officer, target);

        expect(renewed).toEqual({
            allianceId,
            baseId: target.id,
            byBaseId: officer.id,
            rankId: "member",
            invitedAt: now.toISOString(),
            expiresAt: addSeconds(now, INVITE_SECONDS).toISOString(),
        });
        expect(await invitesOf(target)).toEqual([renewed]);
        expect(await target.reports("alliance.invited")).toEqual([
            {
                id: expect.any(String),
                type: "alliance.invited",
                at: now.toISOString(),
                payload: {
                    allianceId,
                    byBaseId: officer.id,
                    rankId: "member",
                    expiresAt: renewed.expiresAt,
                },
                read: false,
            },
        ]);
        expect(sent.map((event) => event.renewed)).toEqual([false, true]);

        // Past the first one's end, the base can still accept; after its own end, it is a new one.
        now = addSeconds(now, INVITE_SECONDS);
        expect((await accept(target, allianceId)).json().error).toBe("UNKNOWN_INVITE");
        await invited(leader, target);
        expect(await target.reports("alliance.invited")).toHaveLength(1);
        expect(sent.at(-1)!.renewed).toBe(false);
    });

    it("stops at the pack's limit of pending invites, where a new one of the same base fits", async () => {
        const [leader, late, ...targets] = await players(2 + INVITE_LIMIT);
        const allianceId = await allianceOf(leader);
        for (const target of targets) {
            await invited(leader, target);
        }

        const refused = await invite(leader, late);
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("INVITE_LIMIT_REACHED");
        expect(await invitesOf(late)).toEqual([]);
        await invited(leader, targets[0], "elder");

        // A place is free when one goes, and when they expire.
        await decline(targets[0], allianceId);
        await invited(leader, late);
        expect((await invite(leader, targets[0])).json().error).toBe("INVITE_LIMIT_REACHED");
        now = addSeconds(now, INVITE_SECONDS);
        await invited(leader, targets[0]);
        expect(await sentInvitesOf(leader)).toHaveLength(1);
    });
});

/** How many reports an inbox shows. */
const FULL = 50;

/** Files `count` other alliances' invite reports, a second apart, the last one now: their ids. */
async function fileInvites(target: Player, count: number): Promise<Array<string>> {
    const allianceIds = Array.from({ length: count }, () => crypto.randomUUID());
    await new PgUnitOfWork(database).run(({ reports }) =>
        reports.add(
            allianceIds.map((allianceId, index) => ({
                baseId: target.id,
                report: {
                    id: allianceId,
                    type: "alliance.invited",
                    at: addSeconds(now, index + 1 - count),
                    payload: { allianceId },
                    read: false,
                },
            }))
        )
    );
    return allianceIds;
}

/** Files `count` reports about something else, a second apart, the last one now. */
async function fileOthers(target: Player, count: number) {
    await new PgUnitOfWork(database).run(({ reports }) =>
        reports.add(
            Array.from({ length: count }, (_, index) => ({
                baseId: target.id,
                report: {
                    id: `other-${index}`,
                    type: "test.other",
                    at: addSeconds(now, index + 1 - count),
                    payload: {},
                    read: false,
                },
            }))
        )
    );
}

const pruneReports = () =>
    new PgUnitOfWork(database).run(({ reports }) => pruneHiddenReports(reports));

describe("the report of an invite", () => {
    it("pushes no other out, however often the alliance invites and revokes", async () => {
        const [leader, target] = await players(2);
        await allianceOf(leader);
        await fileOthers(target, FULL - 1);

        for (let round = 0; round < 5; round += 1) {
            now = addSeconds(now, 1);
            await invited(leader, target, round % 2 === 0 ? "elder" : undefined);
            await revoke(leader, target);
            await pruneReports();
        }

        expect(await target.reports("test.other")).toHaveLength(FULL - 1);
        expect(await target.reports("alliance.invited")).toEqual([
            expect.objectContaining({
                at: now.toISOString(),
                payload: expect.objectContaining({ rankId: "elder" }),
            }),
        ]);
    });

    it("is unread again, also when the reader marks the one before it", async () => {
        const [leader, target] = await players(2);
        await allianceOf(leader);
        await invited(leader, target);
        const markRead = (ids: Array<string> | "all") =>
            app.inject({
                method: "POST",
                url: `/bases/${target.id}/reports/read`,
                headers: target.headers,
                payload: ids === "all" ? { all: true } : { ids },
            });
        const [before] = await target.reports("alliance.invited");
        await invited(leader, target, "elder");

        // The reader hasn't seen the new one yet.
        expect((await markRead([before.id])).statusCode).toBe(200);

        expect(await target.reports("alliance.invited")).toEqual([
            expect.objectContaining({ read: false }),
        ]);
        await markRead("all");
        await invited(leader, target);
        expect(await target.reports("alliance.invited")).toEqual([
            expect.objectContaining({ read: false }),
        ]);
    });

    it("is one per alliance, also when two invite the base at once", async () => {
        const [leader, other, target] = await players(3);
        const alliances = [await allianceOf(leader), await allianceOf(other)];
        await fileOthers(target, FULL - 2);

        for (const rankId of ["member", "elder"]) {
            now = addSeconds(now, 1);
            const answers = await inBaseLockOrder(database, target.id, [
                () => invite(leader, target, rankId),
                () => invite(other, target, rankId),
            ]);
            expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
            await pruneReports();
        }

        const reports = await target.reports("alliance.invited");
        expect(new Set(reports.map(({ payload }) => payload.allianceId))).toEqual(
            new Set(alliances)
        );
        expect(reports.map(({ payload }) => payload.rankId)).toEqual(["elder", "elder"]);
        expect(await target.reports("test.other")).toHaveLength(FULL - 2);
    });

    it("shows the newest ten, when one player founds, invites and disbands again and again", async () => {
        const [founder, target] = await players(2);
        await fileOthers(target, FULL - KEPT_REPEATED_REPORTS);
        const alliances: Array<string> = [];

        for (let round = 0; round < KEPT_REPEATED_REPORTS + 3; round += 1) {
            now = addSeconds(now, 1);
            alliances.unshift(await allianceOf(founder));
            await invited(founder, target);
            expect((await founder.post("/disband")).statusCode).toBe(200);
            await pruneReports();
        }

        expect(
            (await target.reports("alliance.invited")).map(({ payload }) => payload.allianceId)
        ).toEqual(alliances.slice(0, KEPT_REPEATED_REPORTS));
        expect(await target.reports("test.other")).toHaveLength(FULL - KEPT_REPEATED_REPORTS);
    });

    it("of two new alliances at once takes the places of the two oldest of ten", async () => {
        const [leader, other, target] = await players(3);
        const alliances = [await allianceOf(leader), await allianceOf(other)];
        await fileOthers(target, FULL - KEPT_REPEATED_REPORTS);
        const before = await fileInvites(target, KEPT_REPEATED_REPORTS);
        now = addSeconds(now, 1);

        const answers = await inBaseLockOrder(database, target.id, [
            () => invite(leader, target),
            () => invite(other, target),
        ]);

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
        const told = await target.reports("alliance.invited");
        expect(told).toHaveLength(KEPT_REPEATED_REPORTS);
        expect(new Set(told.map(({ payload }) => payload.allianceId))).toEqual(
            new Set([...alliances, ...before.slice(2)])
        );
        expect(await target.reports("test.other")).toHaveLength(FULL - KEPT_REPEATED_REPORTS);
    });

    it("takes the place of its alliance's own, not of the oldest, when there are ten", async () => {
        const [leader, target] = await players(2);
        const older = await fileInvites(target, KEPT_REPEATED_REPORTS - 1);
        const allianceId = await allianceOf(leader);
        now = addSeconds(now, 1);
        await invited(leader, target);
        now = addSeconds(now, 1);

        await invited(leader, target, "elder");

        const told = await target.reports("alliance.invited");
        expect(told.map(({ payload }) => payload.allianceId)).toEqual([
            allianceId,
            ...older.toReversed(),
        ]);
        expect(told[0].payload.rankId).toBe("elder");
    });

    it("leaves an inbox with more than ten, from an older server, as long as it was", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const older = await fileInvites(target, KEPT_REPEATED_REPORTS + 2);
        now = addSeconds(now, 1);

        await invited(leader, target);

        const told = await target.reports("alliance.invited");
        expect(told.map(({ payload }) => payload.allianceId)).toEqual([
            allianceId,
            ...older.slice(1).toReversed(),
        ]);
    });

    it("and a report that a save of the base files at the same time are both there", async () => {
        const [leader, target] = await players(2);
        await allianceOf(leader);
        await invited(leader, target);
        now = addSeconds(now, 1);

        const [answer] = await behindBaseLock(
            database,
            target.id,
            () => [(async () => invite(leader, target, "elder"))()],
            async (bases) => {
                const base = (await bases.findById(target.id))!;
                const report = { id: "saved", type: "test.saved", at: now, payload: {} };
                await bases.update({ ...base, reports: [{ ...report, read: false }] });
            }
        );

        expect(answer.statusCode).toBe(201);
        expect(await target.reports("test.saved")).toHaveLength(1);
        expect(await target.reports("alliance.invited")).toEqual([
            expect.objectContaining({ payload: expect.objectContaining({ rankId: "elder" }) }),
        ]);
    });

    it.each([
        { place: "the newest", hidden: false },
        { place: "hidden", hidden: true },
    ])("leaves the inbox full when maintenance runs meanwhile, being $place", async (row) => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        if (row.hidden) {
            await invited(leader, target);
            now = addSeconds(now, FULL + 1);
            await fileOthers(target, FULL);
        } else {
            await fileOthers(target, FULL);
            now = addSeconds(now, 1);
            await invited(leader, target);
        }
        const report = {
            id: "next",
            type: "alliance.invited",
            at: addSeconds(now, 1),
            payload: { allianceId, rankId: "elder" },
            read: false,
        };

        // The pass sees the inbox as it was before, and passes over what is being replaced.
        await new PgUnitOfWork(database).run(async ({ reports }) => {
            await reports.replace([target.id], report, "allianceId");
            await pruneReports();
        });
        await pruneReports();

        const inbox = await new PgUnitOfWork(database).run(({ reports }) =>
            reports.inbox(target.id)
        );
        expect(inbox).toHaveLength(FULL);
        expect(inbox[0]).toEqual(report);
        expect(inbox.filter(({ type }) => type === "alliance.invited")).toHaveLength(1);
    });

    it("is dated no earlier than the one before it, whatever a server's clock says", async () => {
        const [leader, target] = await players(2);
        await allianceOf(leader);
        const first = now;
        await invited(leader, target);
        now = addSeconds(now, -2);

        await invited(leader, target, "elder");

        expect(await target.reports("alliance.invited")).toEqual([
            expect.objectContaining({ at: first.toISOString() }),
        ]);
        now = first;
    });
});

describe("accepting an invite", () => {
    it.each(["open", "request", "closed"] as const)(
        "lets the base in at the invite's rank while the alliance is %s",
        async (policy) => {
            const [leader, target, other] = await players(3);
            const allianceId = await allianceOf(leader);
            const otherAlliance = await allianceOf(other);
            await setPolicy(leader, policy);
            await invited(leader, target, "officer");
            await invited(other, target);
            await target.post("/request", { allianceId: otherAlliance });

            const joined = await accept(target, allianceId);

            expect(joined.statusCode, joined.body).toBe(200);
            expect(rankIn(joined.json(), target)).toBe("officer");
            for (const told of [leader, target]) {
                expect(await told.reports("alliance.memberJoined")).toEqual([
                    {
                        id: expect.any(String),
                        type: "alliance.memberJoined",
                        at: now.toISOString(),
                        payload: { allianceId, baseId: target.id, joinedBy: "invite" },
                        read: false,
                    },
                ]);
            }
            // Its request and all its invites went with the join.
            expect((await target.get()).json().request).toBeNull();
            expect(await invitesOf(target)).toEqual([]);
            expect(await rowsOf(otherAlliance)).toEqual([]);
            expect((await accept(target, otherAlliance)).json().error).toBe("ALREADY_IN_ALLIANCE");
        }
    );

    it("into a full alliance or rank fails, and keeps the invite", async () => {
        const [leader, elder, target, third, fourth] = await players(5);
        const allianceId = await allianceOf(leader, elder);
        await leader.post("/rank", { baseId: elder.id, rankId: "elder" });
        await invited(leader, target, "elder");

        const refused = await accept(target, allianceId);
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("RANK_FULL");
        expect(await invitesOf(target)).toHaveLength(1);

        for (const joining of [third, fourth]) {
            await joining.post("/request", { allianceId });
            await leader.post("/approve", { baseId: joining.id });
        }
        expect((await accept(target, allianceId)).json().error).toBe("ALLIANCE_FULL");
        expect(await invitesOf(target)).toHaveLength(1);
        expect(await target.reports("alliance.memberJoined")).toEqual([]);

        await leader.post("/kick", { baseId: elder.id });
        const joined = await accept(target, allianceId);
        expect(rankIn(joined.json(), target)).toBe("elder");
    });

    it("needs an invite that hasn't expired", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const refusal = async () => {
            const answer = await accept(target, allianceId);
            return [answer.statusCode, answer.json().error];
        };
        expect(await refusal()).toEqual([404, "UNKNOWN_INVITE"]);
        expect((await accept(target, crypto.randomUUID())).json().error).toBe("UNKNOWN_INVITE");

        await invited(leader, target);
        now = addSeconds(now, INVITE_SECONDS);

        expect(await refusal()).toEqual([404, "UNKNOWN_INVITE"]);
        for (const answer of [await decline(target, allianceId), await revoke(leader, target)]) {
            expect(answer.statusCode).toBe(404);
            expect(answer.json().error).toBe("UNKNOWN_INVITE");
        }
        expect(await invitesOf(target)).toEqual([]);
        expect(await sentInvitesOf(leader)).toEqual([]);
    });

    it("waits out the cooldown, and keeps the invite meanwhile", async () => {
        const cooling = await startApp(await postgres.createDatabase(), {
            allianceCooldownSeconds: 60,
        });
        onTestFinished(() => cooling.close());
        const [leader, target] = await players(2, cooling);
        const allianceId = await allianceOf(leader, target);
        await target.post("/leave");
        expect((await invited(leader, target)).rankId).toBeNull();

        now = addSeconds(now, 59);
        expect((await accept(target, allianceId)).json().error).toBe("ALLIANCE_COOLDOWN");
        now = addSeconds(now, 1);
        expect((await accept(target, allianceId)).statusCode).toBe(200);
    });

    it("works after the member who sent it was kicked", async () => {
        const [leader, officer, target] = await players(3);
        const allianceId = await allianceOf(leader, officer);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        await invited(officer, target, "elder");
        await leader.post("/kick", { baseId: officer.id });

        const joined = await accept(target, allianceId);

        expect(rankIn(joined.json(), target)).toBe("elder");
    });

    it("lands at the lowest rank when a newer pack has dropped the invite's", async () => {
        const databaseUrl = await postgres.createDatabase();
        const before = await startApp(databaseUrl, settings);
        const [leader, target] = await players(2, before);
        const allianceId = await allianceOf(leader);
        await invited(leader, target, "elder");
        await before.close();
        // Only a server that may drop ids starts with this pack.
        const after = await startApp(
            databaseUrl,
            { ...settings, allianceRanks: RANKS.filter(({ id }) => id !== "elder") },
            { allowPackIdRemoval: true }
        );
        onTestFinished(() => after.close());

        const joined = await target.send("POST", "/invites/accept", { allianceId }, after);

        expect(joined.statusCode, joined.body).toBe(200);
        expect(rankIn(joined.json(), target)).toBe("member");
    });
});

describe("an invite goes", () => {
    it("when the base declines it, which only that base can", async () => {
        const [leader, target, other] = await players(3);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);

        expect((await decline(other, allianceId)).json().error).toBe("UNKNOWN_INVITE");
        const answer = await decline(target, allianceId);

        expect(answer.statusCode).toBe(204);
        expect(await rowsOf(allianceId)).toEqual([]);
        expect(ended).toEqual([{ allianceId, baseId: target.id, reason: "declined", at: now }]);
        expect((await accept(target, allianceId)).json().error).toBe("UNKNOWN_INVITE");
    });

    it("when the leader or a rank with invite revokes it, whoever sent it", async () => {
        const [leader, officer, member, target] = await players(4);
        const allianceId = await allianceOf(leader, officer, member);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        await invited(leader, target, "elder");

        expect((await revoke(member, target)).json().error).toBe("NOT_PERMITTED");
        expect((await revoke(target, target)).json().error).toBe("NOT_IN_ALLIANCE");
        const answer = await revoke(officer, target);

        expect(answer.statusCode).toBe(204);
        expect(await rowsOf(allianceId)).toEqual([]);
        expect(ended).toEqual([{ allianceId, baseId: target.id, reason: "revoked", at: now }]);
        expect((await revoke(officer, target)).json().error).toBe("UNKNOWN_INVITE");
    });

    it("when the base founds an alliance, and when it is let in elsewhere", async () => {
        const [leader, founder, joiner, other] = await players(4);
        const allianceId = await allianceOf(leader);
        const otherAlliance = await allianceOf(other);
        await invited(leader, founder);
        await invited(leader, joiner);

        await allianceOf(founder);
        expect(await rowsOf(allianceId)).toEqual([joiner.id]);
        await joiner.post("/request", { allianceId: otherAlliance });
        await other.post("/approve", { baseId: joiner.id });
        expect(await rowsOf(allianceId)).toEqual([]);
    });

    it("when the alliance disbands", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);

        await leader.post("/leave");

        expect(await rowsOf(allianceId)).toEqual([]);
        expect(await invitesOf(target)).toEqual([]);
        expect((await accept(target, allianceId)).json().error).toBe("UNKNOWN_INVITE");
    });
});

describe("an alliance with more invites than a statement has parameters", () => {
    /** The rows are of no base, as if a pack had lowered its limit and no maintenance had run. */
    const COUNT = 70_000;

    it.each(["disbands", "loses its last member", "loses its last member's account"])(
        "%s",
        async (what) => {
            const [leader, target] = await players(2);
            const allianceId = await allianceOf(leader);
            await invited(leader, target);
            await database.transaction(async (transaction) => {
                await transaction.execute(`
                    set local session_replication_role = replica;
                    insert into alliance_invites
                        (alliance_id, base_id, by_base_id, invited_at, expires_at)
                    select '${allianceId}', gen_random_uuid(), '${leader.id}', sent, sent
                    from generate_series(1, ${COUNT}),
                        (select timestamptz '${now.toISOString()}' as sent);
                `);
            });

            if (what === "loses its last member's account") {
                await letDeletionComeDue(leader);
                await deleteOne();
            } else {
                const answer = await leader.post(what === "disbands" ? "/disband" : "/leave");
                expect(answer.statusCode, answer.body).toBe(200);
            }

            expect(await rowsOf(allianceId)).toEqual([]);
        }
    );
});

describe("the account's deletion", () => {
    it("of the invited base drops its invites, and it can't be invited again", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);
        await letDeletionComeDue(target);

        await deleteOne();

        expect(await rowsOf(allianceId)).toEqual([]);
        const refused = await invite(leader, target);
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error).toBe("UNKNOWN_BASE");
    });

    it("of the member who sent it leaves the invite", async () => {
        const [leader, officer, target] = await players(3);
        const allianceId = await allianceOf(leader, officer);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        await invited(officer, target);
        await letDeletionComeDue(officer);

        await deleteOne();

        expect(await invitesOf(target)).toEqual([
            expect.objectContaining({ allianceId, byBaseId: officer.id }),
        ]);
        expect((await accept(target, allianceId)).statusCode).toBe(200);
        expect(await memberIds(app, allianceId, leader)).toEqual([leader.id, target.id].toSorted());
    });

    it("of the leader leaves the invites to the next one, or drops them with the alliance", async () => {
        const [leader, member, target] = await players(3);
        const allianceId = await allianceOf(leader, member);
        await invited(leader, target);
        await letDeletionComeDue(leader);
        await deleteOne();
        expect(await sentInvitesOf(member)).toHaveLength(1);

        await letDeletionComeDue(member);
        await deleteOne();

        expect(await rowsOf(allianceId)).toEqual([]);
        expect(await invitesOf(target)).toEqual([]);
    });
});

describe("a change sent twice with one key", () => {
    it("happens once, and gets the same answer", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const toTarget = { baseId: target.id };

        await twice(leader, "/sent-invites", toTarget);
        await twice(leader, "/sent-invites/revoke", toTarget);
        await twice(leader, "/sent-invites", toTarget);
        await twice(target, "/invites/decline", { allianceId });
        await twice(leader, "/sent-invites", toTarget);
        await twice(target, "/invites/accept", { allianceId });

        expect(sent).toHaveLength(3);
        expect(ended.map(({ reason }) => reason)).toEqual(["revoked", "declined"]);
        expect(await target.reports("alliance.invited")).toHaveLength(1);
        expect(await leader.reports("alliance.memberJoined")).toHaveLength(1);
    });
});

describe("the lists", () => {
    it("of a base come newest first, 50 at a time, without the expired ones", async () => {
        const [leader, target] = await players(2);
        const [world] = await database.select().from(schema.worlds);
        const alliances = Array.from({ length: LISTED + 1 }, (_, index) => ({
            id: crypto.randomUUID(),
            name: `List ${crypto.randomUUID()}`,
            worldId: world.id,
            leaderBaseId: leader.id,
            createdAt: listedAt(index),
        }));
        await database.insert(schema.alliances).values(alliances);
        const rows = alliances.map(({ id, createdAt }, index) => ({
            allianceId: id,
            baseId: target.id,
            byBaseId: leader.id,
            invitedAt: createdAt,
            // The last one ends right now.
            expiresAt: index === LISTED ? now : addSeconds(now, 1),
        }));
        await database.insert(schema.allianceInvites).values(rows);

        const pages = await readAll(target, "/invites");

        expect(pages.map(({ length }) => length)).toEqual([50, LISTED - 50]);
        const listed = pages.flat();
        expect(new Set(listed.map(({ allianceId }) => allianceId))).toEqual(
            new Set(rows.slice(0, LISTED).map(({ allianceId }) => allianceId))
        );
        const times = listed.map((row) => row.invitedAt);
        expect(times).toEqual(times.toSorted().toReversed());
        expect((await target.get("/invites?after=yesterday")).statusCode).toBe(400);
    });

    it("of an alliance do too", async () => {
        const [leader] = await players(1);
        const allianceId = await allianceOf(leader);
        const template = (await database.select().from(schema.bases)).find(
            ({ id }) => id === leader.id
        )!;
        const bases = Array.from({ length: LISTED }, (_, index) => ({
            ...template,
            id: crypto.randomUUID(),
            accountId: crypto.randomUUID(),
            name: `list-${crypto.randomUUID()}`,
            x: 10_000 + index,
            y: 10_000,
        }));
        await database
            .insert(schema.accounts)
            .values(bases.map(({ accountId }) => ({ id: accountId, createdAt: now })));
        await database.insert(schema.bases).values(bases);
        await database.insert(schema.allianceInvites).values(
            bases.map(({ id }, index) => ({
                allianceId,
                baseId: id,
                byBaseId: leader.id,
                invitedAt: listedAt(index),
                expiresAt: addSeconds(now, 1),
            }))
        );

        const pages = await readAll(leader, "/sent-invites");

        expect(pages.map(({ length }) => length)).toEqual([50, LISTED - 50]);
        expect(new Set(pages.flat().map(({ baseId }) => baseId))).toEqual(
            new Set(bases.map(({ id }) => id))
        );
    });

    it("are read from their indexes, in order, also when there are many", async () => {
        const databaseUrl = await postgres.createDatabase();
        await (await startApp(databaseUrl, settings)).close();
        const setup = connectForTest(databaseUrl);
        const [allianceId, baseId] = [crypto.randomUUID(), crypto.randomUUID()];
        const moment = now.toISOString();
        // Rows on their own, without the alliances and bases they are of.
        await setup.transaction(async (transaction) => {
            await transaction.execute(`
                set local session_replication_role = replica;
                insert into alliance_invites
                    (alliance_id, base_id, by_base_id, invited_at, expires_at)
                select
                    case when i % 4 = 0 then '${allianceId}' else gen_random_uuid() end,
                    case when i % 4 = 1 then '${baseId}' else gen_random_uuid() end,
                    gen_random_uuid(),
                    timestamptz '${moment}' - i * interval '1 second',
                    timestamptz '${moment}' + interval '1 day'
                from generate_series(1, 20000) i;
            `);
        });
        await setup.execute("analyze alliance_invites");
        const name = new URL(databaseUrl).pathname.slice(1);
        await setup.execute(`
            alter database ${name} set session_preload_libraries = 'auto_explain';
            alter database ${name} set auto_explain.log_min_duration = 0;
            alter database ${name} set auto_explain.log_level = 'notice';
        `);
        const reader = connectForTest(databaseUrl);
        let plans: Array<string> = [];
        reader.$client.on("connect", (client) =>
            client.on("notice", ({ message = "" }) => void plans.push(message))
        );
        const query = { now, limit: 51, after: { invitedAt: now, id: crypto.randomUUID() } };
        const planOf = async (
            read: Parameters<PgUnitOfWork["run"]>[0]
        ): Promise<string | undefined> => {
            plans = [];
            await new PgUnitOfWork(reader).run(read);
            return plans.find((plan) => plan.includes("alliance_invites"));
        };

        const lists = {
            alliance_invites_base_idx: await planOf(({ allianceInvites }) =>
                allianceInvites.listOfBase(baseId, query)
            ),
            alliance_invites_alliance_idx: await planOf(({ allianceInvites }) =>
                allianceInvites.listOfAlliance(allianceId, query)
            ),
        };

        for (const [index, plan] of Object.entries(lists)) {
            expect(plan).toContain(`Index Scan Backward using ${index}`);
            expect(plan).not.toContain("Sort");
        }
    });
});

describe("maintenance", () => {
    /** How long rows stay after they stop counting, unless the server says otherwise. */
    const MARGIN_SECONDS = 24 * 60 * 60;

    it("deletes an invite once it expired longer ago than the margin", async () => {
        const [leader, first, second] = await players(3);
        const allianceId = await allianceOf(leader);
        await invited(leader, first);
        now = addSeconds(now, 1);
        await invited(leader, second);
        now = addSeconds(now, INVITE_SECONDS + MARGIN_SECONDS - 1);

        await prune();
        expect(await rowsOf(allianceId)).toHaveLength(2);
        now = addSeconds(now, 1);

        expect((await prune()).json().allianceInvites).toBe(1);
        expect(await rowsOf(allianceId)).toEqual([second.id]);
    });

    it("deletes more than one batch, and leaves one that is being sent again", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);
        now = addSeconds(now, INVITE_SECONDS + MARGIN_SECONDS + 1);
        // Clears what earlier tests left, so that the counts are this test's.
        await database.execute(`delete from alliance_invites where alliance_id <> '${allianceId}'`);
        await database.transaction(async (transaction) => {
            await transaction.execute(`
                set local session_replication_role = replica;
                insert into alliance_invites
                    (alliance_id, base_id, by_base_id, invited_at, expires_at)
                select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now, now
                from generate_series(1, 1500), (select timestamptz '2020-01-01' as now);
            `);
        });

        // A new invite in place of the expired one isn't committed yet: the pass doesn't wait.
        await new PgUnitOfWork(database).run(async ({ allianceInvites }) => {
            const expired = (await allianceInvites.find(allianceId, target.id))!;
            await allianceInvites.save({
                ...expired,
                invitedAt: now,
                expiresAt: addSeconds(now, INVITE_SECONDS),
            });
            expect((await prune()).json().allianceInvites).toBe(1500);
        });

        expect((await prune()).json().allianceInvites).toBe(0);
        expect(await invitesOf(target)).toHaveLength(1);
        expect(await database.$count(schema.allianceInvites)).toBe(1);
    });
});

describe("at the same moment", () => {
    it("two invited bases want the last place: the first gets it, the other keeps its invite", async () => {
        const [leader, second, third, first, late] = await players(5);
        const allianceId = await allianceOf(leader, second, third);
        await invited(leader, first);
        await invited(leader, late);

        const [joined, refused] = await inAllianceLockOrder(database, allianceId, [
            () => accept(first, allianceId),
            () => accept(late, allianceId),
        ]);

        expect(joined.statusCode).toBe(200);
        expect(refused.json().error).toBe("ALLIANCE_FULL");
        expect(await memberIds(app, allianceId, leader)).toHaveLength(SIZE);
        expect(await rowsOf(allianceId)).toEqual([late.id]);
    });

    it("two invited bases want the last seat of a rank: the first gets it", async () => {
        const [leader, first, late] = await players(3);
        const allianceId = await allianceOf(leader);
        await invited(leader, first, "elder");
        await invited(leader, late, "elder");

        const [joined, refused] = await inAllianceLockOrder(database, allianceId, [
            () => accept(first, allianceId),
            () => accept(late, allianceId),
        ]);

        expect(rankIn(joined.json(), first)).toBe("elder");
        expect(refused.json().error).toBe("RANK_FULL");
        expect(await rowsOf(allianceId)).toEqual([late.id]);
    });

    it("an accept and a revoke: whichever comes first wins", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const acceptIt = () => accept(target, allianceId);
        const revokeIt = () => revoke(leader, target);

        await invited(leader, target);
        const [revoked, tooLate] = await inAllianceLockOrder(database, allianceId, [
            revokeIt,
            acceptIt,
        ]);
        expect(revoked.statusCode).toBe(204);
        expect(tooLate.json().error).toBe("UNKNOWN_INVITE");
        expect(await allianceIdOf(target)).toBeNull();

        await invited(leader, target);
        const [joined, gone] = await inAllianceLockOrder(database, allianceId, [
            acceptIt,
            revokeIt,
        ]);
        expect(joined.statusCode).toBe(200);
        expect(gone.json().error).toBe("UNKNOWN_INVITE");
        expect(await allianceIdOf(target)).toBe(allianceId);
    });

    it("an accept and a decline: whichever comes first wins", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const acceptIt = () => accept(target, allianceId);
        const declineIt = () => decline(target, allianceId);

        await invited(leader, target);
        const [declined, tooLate] = await inBaseLockOrder(database, target.id, [
            declineIt,
            acceptIt,
        ]);
        expect(declined.statusCode).toBe(204);
        expect(tooLate.json().error).toBe("UNKNOWN_INVITE");

        await invited(leader, target);
        const [joined, gone] = await inBaseLockOrder(database, target.id, [acceptIt, declineIt]);
        expect(joined.statusCode).toBe(200);
        expect(gone.json().error).toBe("UNKNOWN_INVITE");
    });

    it("a revoke and a decline: one ends the invite, with one event", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        const revokeIt = () => revoke(leader, target);
        const declineIt = () => decline(target, allianceId);

        for (const [starts, reason] of [
            [[revokeIt, declineIt], "revoked"],
            [[declineIt, revokeIt], "declined"],
        ] as const) {
            await invited(leader, target);
            ended = [];
            const [first, late] = await inBaseLockOrder(database, target.id, starts);

            expect(first.statusCode).toBe(204);
            expect(late.statusCode).toBe(404);
            expect(late.json().error).toBe("UNKNOWN_INVITE");
            expect(ended).toEqual([{ allianceId, baseId: target.id, reason, at: now }]);
        }
    });

    it("an accept that waits past the invite's end finds it expired", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);
        now = addSeconds(now, INVITE_SECONDS - 1);

        const [refused] = await behindBaseLock(
            database,
            target.id,
            () => [(async () => accept(target, allianceId))()],
            () => {
                now = addSeconds(now, 1);
            }
        );

        expect(refused.json().error).toBe("UNKNOWN_INVITE");
        expect(await allianceIdOf(target)).toBeNull();
    });

    it("an accept and a disband: no invite is left, and nobody is in what is gone", async () => {
        const [leader, target] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, target);
        const [disbanded, refused] = await inAllianceLockOrder(database, allianceId, [
            () => leader.post("/disband"),
            () => accept(target, allianceId),
        ]);
        expect(disbanded.statusCode).toBe(200);
        expect(refused.json().error).toBe("UNKNOWN_INVITE");
        expect(await rowsOf(allianceId)).toEqual([]);

        const next = await allianceOf(leader);
        await invited(leader, target);
        const answers = await inAllianceLockOrder(database, next, [
            () => accept(target, next),
            () => leader.post("/disband"),
        ]);
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(await allianceIdOf(target)).toBeNull();
    });

    it("an invite and a disband: the invite goes with the alliance, or isn't sent", async () => {
        const [leader, officer, target] = await players(3);
        const setUp = async () => {
            const allianceId = await allianceOf(leader, officer);
            await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
            return allianceId;
        };
        const send = () => invite(officer, target);
        const disband = () => leader.post("/disband");

        const first = await setUp();
        const answers = await inAllianceLockOrder(database, first, [send, disband]);
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 200]);
        expect(await rowsOf(first)).toEqual([]);

        const second = await setUp();
        const [, refused] = await inAllianceLockOrder(database, second, [disband, send]);
        expect(refused.json().error).toBe("NOT_IN_ALLIANCE");
        expect(await rowsOf(second)).toEqual([]);
    });

    it("an accept and the closing of the alliance: both happen, in either order", async () => {
        const [leader, first, second] = await players(3);
        const allianceId = await allianceOf(leader);
        await invited(leader, first);
        await invited(leader, second);

        const before = await inAllianceLockOrder(database, allianceId, [
            () => setPolicy(leader, "closed"),
            () => accept(first, allianceId),
        ]);
        const after = await inAllianceLockOrder(database, allianceId, [
            () => accept(second, allianceId),
            () => setPolicy(leader, "open"),
        ]);

        expect([...before, ...after].map(({ statusCode }) => statusCode)).toEqual([
            200, 200, 200, 200,
        ]);
        expect(await memberIds(app, allianceId, leader)).toHaveLength(3);
    });

    it("an accept waits for a kick, and gets the place it frees", async () => {
        const [leader, officer, second, third, target] = await players(5);
        const allianceId = await allianceOf(leader, officer, second, third);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        await invited(officer, target);

        const [kicked, joined] = await inAllianceLockOrder(database, allianceId, [
            () => leader.post("/kick", { baseId: officer.id }),
            () => accept(target, allianceId),
        ]);

        expect(kicked.statusCode).toBe(200);
        expect(joined.statusCode, joined.body).toBe(200);
        expect(await memberIds(app, allianceId, leader)).toEqual(
            [leader.id, second.id, third.id, target.id].toSorted()
        );
    });

    it("one base accepts two invites: it ends up in one alliance, without invites", async () => {
        const [leader, other, target] = await players(3);
        const alliances = [await allianceOf(leader), await allianceOf(other)];
        await invited(leader, target);
        await invited(other, target);

        // Each holds its own alliance and waits for the base.
        const [joined, refused] = await inBaseLockOrder(
            database,
            target.id,
            alliances.map((allianceId) => () => accept(target, allianceId))
        );

        expect(joined.statusCode).toBe(200);
        expect(refused.json().error).toBe("ALREADY_IN_ALLIANCE");
        expect(await allianceIdOf(target)).toBe(alliances[0]);
        for (const allianceId of alliances) {
            expect(await rowsOf(allianceId)).toEqual([]);
        }
    });

    it("two members send the last invite the limit allows: the first gets it", async () => {
        const [leader, officer, first, late, ...waiting] = await players(4 + INVITE_LIMIT - 1);
        const allianceId = await allianceOf(leader, officer);
        await leader.post("/rank", { baseId: officer.id, rankId: "officer" });
        for (const target of waiting) {
            await invited(leader, target);
        }

        const [accepted, refused] = await inAllianceLockOrder(database, allianceId, [
            () => invite(leader, first),
            () => invite(officer, late),
        ]);

        expect(accepted.statusCode).toBe(201);
        expect(refused.json().error).toBe("INVITE_LIMIT_REACHED");
        expect(await rowsOf(allianceId)).toHaveLength(INVITE_LIMIT);
        expect(await invitesOf(late)).toEqual([]);
    });

    it("an invite and the base's own founding: no member keeps an invite", async () => {
        const [leader, first, second] = await players(3);
        const allianceId = await allianceOf(leader);

        const answers = await inBaseLockOrder(database, first.id, [
            () => invite(leader, first),
            foundOwn(first),
        ]);
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
        const [founded, refused] = await inBaseLockOrder(database, second.id, [
            foundOwn(second),
            () => invite(leader, second),
        ]);
        expect(founded.statusCode).toBe(201);
        expect(refused.json().error).toBe("ALREADY_IN_ALLIANCE");

        expect(await rowsOf(allianceId)).toEqual([]);
    });

    it("an invite and the deletion of the base's account: none is left", async () => {
        const [leader, first, second] = await players(3);
        const allianceId = await allianceOf(leader);

        await letDeletionComeDue(first);
        const [refused, deleted] = (
            await inBaseLockOrder(database, first.id, [() => prune(), () => invite(leader, first)])
        ).toReversed();
        expect(deleted.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(refused.json().error).toBe("UNKNOWN_BASE");

        await letDeletionComeDue(second);
        const [accepted, carriedOut] = await inBaseLockOrder(database, second.id, [
            () => invite(leader, second),
            () => prune(),
        ]);
        expect(accepted.statusCode).toBe(201);
        expect(carriedOut.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await rowsOf(allianceId)).toEqual([]);
    });

    it("an accept and the deletion of the leader's account, the last member's", async () => {
        const [leader, first] = await players(2);
        const allianceId = await allianceOf(leader);
        await invited(leader, first);
        await letDeletionComeDue(leader);

        const [joined, deleted] = await inAllianceLockOrder(database, allianceId, [
            () => accept(first, allianceId),
            () => prune(),
        ]);

        expect(joined.statusCode).toBe(200);
        expect(deleted.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(await memberIds(app, allianceId, first)).toEqual([first.id]);

        const [second] = await players(1);
        await invited(first, second);
        await letDeletionComeDue(first);
        const [gone, refused] = await inAllianceLockOrder(database, allianceId, [
            () => prune(),
            () => accept(second, allianceId),
        ]);
        expect(gone.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
        expect(refused.json().error).toBe("UNKNOWN_INVITE");
        expect(await rowsOf(allianceId)).toEqual([]);
    });

    it("disbands and joins that share invited bases don't wait for each other in a circle", async () => {
        const [first, second, open, one, two] = await players(5);
        const alliances = [await allianceOf(first), await allianceOf(second)];
        const target = await allianceOf(open);
        await setPolicy(open, "open");
        for (const leader of [first, second]) {
            for (const player of [one, two]) {
                await invited(leader, player);
            }
        }

        // Every one of them needs the lower base's row, or both.
        const [lower] = [one, two].toSorted((a, b) => (a.id < b.id ? -1 : 1));
        const answers = await inBaseLockOrder(database, lower.id, [
            () => first.post("/disband"),
            () => second.post("/disband"),
            () => lower.post("/join", { allianceId: target }),
        ]);
        const higher = lower === one ? two : one;
        const last = await higher.post("/join", { allianceId: target });

        expect([...answers, last].map(({ statusCode }) => statusCode)).toEqual([
            200, 200, 200, 200,
        ]);
        for (const allianceId of alliances) {
            expect(await rowsOf(allianceId)).toEqual([]);
        }
        expect(await memberIds(app, target, open)).toHaveLength(3);
    });

    it("anything goes: every request gets an answer, and no member keeps an invite", async () => {
        const leaders = await players(4);
        const targets = await players(6);
        const refusals = new Set<string>();
        for (let round = 0; round < 5; round += 1) {
            const alliances = await Promise.all(leaders.map((leader) => allianceOf(leader)));
            await Promise.all(leaders.map((leader) => setPolicy(leader, "open")));
            // The same invites in another order each time, then everything at once.
            await Promise.all(
                targets.flatMap((target, at) =>
                    [0, 1].map((step) => invite(leaders[(at + round + step) % 4], target))
                )
            );
            const answers = await Promise.all([
                ...targets.flatMap((target, at) => {
                    const [near, far] = [0, 1].map((step) => alliances[(at + round + step) % 4]);
                    return [
                        accept(target, near),
                        accept(target, far),
                        at % 2 === 0
                            ? decline(target, near)
                            : target.post("/join", { allianceId: far }),
                        revoke(leaders[(at + round) % 4], target),
                    ];
                }),
                leaders[round % 4].post("/disband"),
                leaders[(round + 1) % 4].post("/disband"),
            ]);
            for (const answer of answers) {
                expect(answer.statusCode, answer.body).toBeLessThan(500);
                if (answer.statusCode >= 400) {
                    refusals.add(answer.json().error);
                }
            }

            const memberships = await database.select().from(schema.allianceMemberships);
            const members = memberships
                .filter(({ leftAt }) => leftAt === null)
                .map(({ baseId }) => baseId);
            expect(new Set(members).size).toBe(members.length);
            const rows = await database.select().from(schema.allianceInvites);
            expect(rows.filter(({ baseId }) => members.includes(baseId))).toEqual([]);

            await Promise.all([...leaders, ...targets].map((player) => player.post("/leave")));
            now = addSeconds(now, 1);
        }
        const expected = [
            "ALLIANCE_FULL",
            "ALREADY_IN_ALLIANCE",
            "NOT_IN_ALLIANCE",
            "UNKNOWN_ALLIANCE",
            "UNKNOWN_INVITE",
        ];
        expect([...refusals].filter((error) => !expected.includes(error))).toEqual([]);
    });
});
