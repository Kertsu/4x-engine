import { addMilliseconds } from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { arrivalDatabase } from "./arrival-fixture.js";
import { attackPack, removePack } from "./attack-players.js";
import { randomFrom } from "./seeded-random.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const SINGLE_SEATS = ["rank-2", "seat-1", "seat-2"];

const state = arrivalDatabase();
let packDir: string;
beforeAll(async () => {
    packDir = await attackPack({
        allianceCooldownSeconds: undefined,
        allianceRanks: [{ id: "rank-1" }, { id: "rank-2", cap: 1 }, { id: "rank-3" }],
        allianceTitles: [
            { id: "seat-1", seats: 1 },
            { id: "seat-2", seats: 1, minRank: "rank-2" },
        ],
    });
});
afterAll(() => removePack(packDir));

/** A server whose clock is `skewMs` ahead of the test's. */
async function server(skewMs: number) {
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: packDir,
        clock: { now: () => addMilliseconds(state.now, skewMs) },
    });
    onTestFinished(() => app.close());
    return app;
}

type Seat = typeof schema.allianceRoleStints.$inferSelect;

const allSeats = () => state.database.select().from(schema.allianceRoleStints);
const allMemberships = () => state.database.select().from(schema.allianceMemberships);

const lengthOf = ({ startedAt, endedAt }: Seat) =>
    (endedAt ?? new Date(8.64e15)).getTime() - startedAt.getTime();

/** Pairs of stints that both last at some moment, of those that `isSame` tells to exclude it. */
const overlapping = (seats: ReadonlyArray<Seat>, isSame: (one: Seat, other: Seat) => boolean) =>
    seats.flatMap((one, index) =>
        seats
            .slice(index + 1)
            .filter(
                (other) =>
                    isSame(one, other) &&
                    lengthOf(one) > 0 &&
                    lengthOf(other) > 0 &&
                    one.startedAt.getTime() < other.startedAt.getTime() + lengthOf(other) &&
                    other.startedAt.getTime() < one.startedAt.getTime() + lengthOf(one)
            )
            .map((other) => [one, other])
    );

/** Fails when a seat's history can't have been so, whichever clocks dated it. */
async function expectSoundSeats() {
    const [seats, memberships] = [await allSeats(), await allMemberships()];

    expect(seats.filter((seat) => lengthOf(seat) < 0)).toEqual([]);
    /** Its holder's current stint for an open seat, the holder's first there for another. */
    const joinedAtOf = ({ baseId, allianceId, endedAt }: Seat) =>
        Math.min(
            ...memberships
                .filter((stint) => stint.baseId === baseId && stint.allianceId === allianceId)
                .filter(({ leftAt }) => endedAt !== null || leftAt === null)
                .map(({ joinedAt }) => joinedAt.getTime())
        );
    expect(seats.filter((seat) => joinedAtOf(seat) > seat.startedAt.getTime())).toEqual([]);
    expect(
        overlapping(seats, (one, other) => one.baseId === other.baseId && one.kind === other.kind)
    ).toEqual([]);
    expect(
        overlapping(
            seats,
            (one, other) =>
                SINGLE_SEATS.includes(one.roleId) &&
                one.roleId === other.roleId &&
                one.allianceId === other.allianceId
        )
    ).toEqual([]);

    return seats;
}

const AHEAD_MS = 4000;
const aheadOfNow = () => addMilliseconds(state.now, AHEAD_MS);

/** The base's stints of `roleId`, oldest first. */
async function stintsOf({ id }: Player, roleId: string) {
    return (await allSeats())
        .filter((seat) => seat.baseId === id && seat.roleId === roleId)
        .toSorted((left, right) => left.startedAt.getTime() - right.startedAt.getTime());
}

/** Two servers, the second ahead, and players in the alliance of the first of them. */
async function setUp(members: number) {
    const [app, ahead] = [await server(0), await server(AHEAD_MS)];
    const players: Array<Player> = [];
    while (players.length < members) {
        players.push(await foundPlayer(app));
    }
    const [leader, ...others] = players;
    await allianceOf(leader, ...others);
    const change = async (path: string, payload: object, on: FastifyInstance = app) => {
        const answer = await leader.send("POST", path, payload, on);
        expect(answer.statusCode, answer.body).toBe(200);
    };

    return { app, ahead, leader, others, change };
}

it("ends no rank before it began when a member who joined later than now gets another", async () => {
    const { app, ahead, others } = await setUp(2);
    const [moving] = others;
    const next = await foundPlayer(app);
    const allianceId = await allianceOf(next);
    expect((await moving.send("POST", "/leave", undefined, ahead)).statusCode).toBe(200);
    await moving.post("/request", { allianceId });
    expect((await next.post("/approve", { baseId: moving.id })).statusCode).toBe(200);

    const ranked = await next.post("/rank", { baseId: moving.id, rankId: "rank-2" });
    expect(ranked.statusCode, ranked.body).toBe(200);

    const at = aheadOfNow();
    const [, first] = await stintsOf(moving, "rank-1");
    expect(first).toMatchObject({ allianceId, startedAt: at, endedAt: at });
    expect(await stintsOf(moving, "rank-2")).toMatchObject([{ startedAt: at, endedAt: null }]);
    await expectSoundSeats();
});

describe("a rank given by the clock ahead whose holder loses it by the one behind", () => {
    it.each<{ way: string; lose: (holder: Player, leader: Player) => ReturnType<Player["post"]> }>([
        { way: "leave", lose: (holder) => holder.post("/leave") },
        { way: "kick", lose: (holder, leader) => leader.post("/kick", { baseId: holder.id }) },
        { way: "disband", lose: (_, leader) => leader.post("/disband") },
        { way: "the leader leaves", lose: (_, leader) => leader.post("/leave") },
        {
            way: "a new leader",
            lose: (holder, leader) => leader.post("/leader", { baseId: holder.id }),
        },
    ])("ends when it began: $way", async ({ lose }) => {
        const { ahead, leader, others, change } = await setUp(2);
        const [holder] = others;
        await change("/rank", { baseId: holder.id, rankId: "rank-3" }, ahead);

        const lost = await lose(holder, leader);
        expect(lost.statusCode, lost.body).toBe(200);

        const at = aheadOfNow();
        expect(await stintsOf(holder, "rank-3")).toMatchObject([{ startedAt: at, endedAt: at }]);
        await expectSoundSeats();
    });
});

it("begins no title before its holder joined by the clock ahead", async () => {
    const { app, ahead, change } = await setUp(1);
    const joining = await foundPlayer(app);
    const { allianceId } = (await allMemberships())[0];
    await joining.post("/request", { allianceId });
    await change("/approve", { baseId: joining.id }, ahead);

    await change("/title", { baseId: joining.id, titleId: "seat-1" });

    expect(await stintsOf(joining, "seat-1")).toMatchObject([{ startedAt: aheadOfNow() }]);
});

it("begins a seat when the holder before it lost it by the clock ahead", async () => {
    const { ahead, others, change } = await setUp(4);
    const [first, second, free] = others;
    await change("/title", { baseId: first.id, titleId: "seat-1" });
    await change("/title", { baseId: first.id, titleId: null }, ahead);

    await change("/title", { baseId: second.id, titleId: "seat-1" });
    await change("/title", { baseId: first.id, titleId: null });
    await change("/rank", { baseId: free.id, rankId: "rank-3" });

    expect(await stintsOf(first, "seat-1")).toMatchObject([{ endedAt: aheadOfNow() }]);
    expect(await stintsOf(second, "seat-1")).toMatchObject([{ startedAt: aheadOfNow() }]);
    // A seat that nobody has had changes by the server's own time.
    expect(await stintsOf(free, "rank-3")).toMatchObject([{ startedAt: state.now }]);
});

it("begins no seat in the next alliance before the one in the last ended", async () => {
    const { app, ahead, others, change } = await setUp(2);
    const [holder] = others;
    // Leaving ends the older rank with this one, 4 s after the base left.
    await change("/title", { baseId: holder.id, titleId: "seat-1" }, ahead);
    const next = await foundPlayer(app);
    const allianceId = await allianceOf(next);
    expect((await holder.post("/leave")).statusCode).toBe(200);
    await holder.post("/request", { allianceId });
    expect((await next.post("/approve", { baseId: holder.id })).statusCode).toBe(200);

    const [last, first] = await stintsOf(holder, "rank-1");
    expect(last.endedAt).toEqual(aheadOfNow());
    expect(first).toMatchObject({ allianceId, startedAt: last.endedAt });
});

const STEPS = 200;
/** The most that servers' clocks may be apart is 5 seconds: each is half of it off. */
const SKEW_MS = 2500;

it.each([1, 2, 3])(
    "keeps every seat's history sound, whoever changes it (seed %i)",
    async (seed) => {
        const random = randomFrom(seed);
        const pick = <T>(list: ReadonlyArray<T>) => list[random(list.length)];
        const servers = [await server(-SKEW_MS), await server(SKEW_MS)];
        const players: Array<Player> = [];
        while (players.length < 6) {
            players.push(await foundPlayer(servers[0]));
        }
        for (const leader of players.slice(0, 2)) {
            await allianceOf(leader);
            await leader.send("PATCH", "/join-settings", { joinPolicy: "open" });
        }

        /** One change on a random server; most of a leader's go through, as members are known. */
        const change = async () => {
            const alliances = await state.database.select().from(schema.alliances);
            const members = (await allMemberships()).filter(({ leftAt }) => leftAt === null);
            const on = pick(servers);
            const outside = players.filter(
                ({ id }) => !members.some(({ baseId }) => baseId === id)
            );
            if (alliances.length < 2 && outside.length > 0) {
                const founder = pick(outside);
                await founder.send(
                    "POST",
                    "",
                    { name: `A ${crypto.randomUUID().slice(0, 8)}` },
                    on
                );
                return founder.send("PATCH", "/join-settings", { joinPolicy: "open" }, on);
            }

            const { id: allianceId, leaderBaseId } = pick(alliances);
            const leader = players.find(({ id }) => id === leaderBaseId)!;
            const own = members.filter((member) => member.allianceId === allianceId);
            const others = own.filter(({ baseId }) => baseId !== leaderBaseId);
            const { baseId } = pick(others.length > 0 ? others : own);
            const member = players.find(({ id }) => id === baseId)!;
            const join = () => pick([...outside, member]).send("POST", "/join", { allianceId }, on);
            const rank = () => {
                const rankId = pick(["rank-1", "rank-2", "rank-2", "rank-3"]);
                return leader.send("POST", "/rank", { baseId, rankId }, on);
            };
            const title = () => {
                const titleId = pick(["seat-1", "seat-1", "seat-2", null]);
                return leader.send("POST", "/title", { baseId, titleId }, on);
            };
            const leave = () => member.send("POST", "/leave", undefined, on);
            const kick = () => leader.send("POST", "/kick", { baseId }, on);
            const lead = () => leader.send("POST", "/leader", { baseId }, on);
            const disband = () => leader.send("POST", "/disband", undefined, on);
            const ending = pick([leave, leave, kick, lead, random(3) === 0 ? disband : leave]);
            return pick([join, join, rank, rank, title, title, ending])();
        };

        for (let step = 0; step < STEPS; step += 1) {
            const { statusCode, body } = await change();
            expect(statusCode, body).toBeLessThan(500);
            await expectSoundSeats();
            state.now = addMilliseconds(state.now, random(1500));
        }

        const seats = await expectSoundSeats();
        // Enough happened, and some of it by a clock behind right after one ahead.
        expect(seats.length).toBeGreaterThan(40);
        expect(seats.filter((seat) => lengthOf(seat) === 0).length).toBeGreaterThan(0);
    }
);
