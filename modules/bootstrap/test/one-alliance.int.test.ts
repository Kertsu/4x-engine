import {
    DomainEventBus,
    type AllianceMemberJoined,
    type AllianceMemberLeft,
    type AllianceView,
} from "@4x-engine/application";
import { addMilliseconds } from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { arrivalDatabase } from "./arrival-fixture.js";
import { attackPack, attackPlayer, RALLY_WAIT_SECONDS, removePack } from "./attack-players.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
beforeAll(async () => {
    packDir = await attackPack({ allianceCooldownSeconds: undefined });
});
afterAll(() => removePack(packDir));

/** The changes that either server published. */
let joins: Array<AllianceMemberJoined>;
let departures: Array<Pick<AllianceMemberLeft, "allianceId" | "at">>;
beforeEach(() => {
    joins = [];
    departures = [];
});

/** A server whose clock is `skewMs` ahead of the test's. */
async function server(skewMs: number) {
    const domainEvents = new DomainEventBus(() => {});
    domainEvents.listen("alliance.member-joined", ({ payload }) => void joins.push(payload));
    domainEvents.listen("alliance.member-left", ({ payload }) => void departures.push(payload));
    domainEvents.listen("alliance.disbanded", ({ payload }) => void departures.push(payload));
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: packDir,
        clock: { now: () => addMilliseconds(state.now, skewMs) },
        domainEvents,
    });
    onTestFinished(() => app.close());
    return app;
}

const allStints = () => state.database.select().from(schema.allianceMemberships);

/** The base's stints, oldest first. */
async function stintsOf({ id }: Player) {
    return (await allStints())
        .filter(({ baseId }) => baseId === id)
        .toSorted((left, right) => left.joinedAt.getTime() - right.joinedAt.getTime());
}

const AHEAD_MS = 4000;

describe("a base that left by a clock ahead and gets in by one behind", () => {
    it.each<{
        way: string;
        /** `other` leads the alliance; answers with the one that the base is in then. */
        join: (joining: Player, other: Player, allianceId: string) => ReturnType<Player["post"]>;
    }>([
        { way: "founding", join: (joining) => joining.post("", { name: "Next" }) },
        {
            way: "open",
            join: async (joining, other, allianceId) => {
                await other.send("PATCH", "/join-settings", { joinPolicy: "open" });
                return joining.post("/join", { allianceId });
            },
        },
        {
            way: "request",
            join: async (joining, other, allianceId) => {
                await joining.post("/request", { allianceId });
                return other.post("/approve", { baseId: joining.id });
            },
        },
        {
            way: "invite",
            join: async (joining, other, allianceId) => {
                await other.post("/sent-invites", { baseId: joining.id });
                return joining.post("/invites/accept", { allianceId });
            },
        },
    ])("joins from the end of its last stint: $way", async ({ way, join }) => {
        const [app, ahead] = [await server(0), await server(AHEAD_MS)];
        const [leader, member, target, other] = [
            await attackPlayer(app, state, { at: [0, 0] }),
            await attackPlayer(app, state, { at: [3, 0] }),
            await attackPlayer(app, state, { at: [6, 0] }),
            await attackPlayer(app, state, { at: [9, 0] }),
        ];
        await allianceOf(member, leader);
        const allianceId = await allianceOf(other);
        await leader.rally(target);
        // The launch is a second off by this clock, and three behind by the other.
        state.now = addMilliseconds(state.now, RALLY_WAIT_SECONDS * 1000 - 1000);

        expect((await leader.send("POST", "/leave", undefined, ahead)).statusCode).toBe(200);
        const joined = await join(leader, other, allianceId);
        expect(joined.statusCode, joined.body).toBeLessThan(300);

        const leftAt = addMilliseconds(state.now, AHEAD_MS);
        const [last, next] = await stintsOf(leader);
        expect(last.leftAt).toEqual(leftAt);
        expect(next).toMatchObject({ joinedAt: leftAt, leftAt: null });
        // The answer, the event and the report tell the same.
        const { members } = joined.json<AllianceView>();
        expect(members.find(({ baseId }) => baseId === leader.id)!.joinedAt).toBe(
            leftAt.toISOString()
        );
        expect(joins.at(-1)).toMatchObject({ baseId: leader.id, joinedBy: way, at: leftAt });
        if (way !== "founding") {
            expect((await other.reports("alliance.memberJoined"))[0]).toMatchObject({
                at: leftAt.toISOString(),
                payload: { baseId: leader.id, joinedBy: way },
            });
        }
    });
});

describe("a base that joined by a clock ahead and gets out by one behind", () => {
    it.each<{
        way: string;
        leave: (leaving: Player, leader: Player) => ReturnType<Player["post"]>;
    }>([
        { way: "leave", leave: (leaving) => leaving.post("/leave") },
        { way: "kick", leave: (leaving, leader) => leader.post("/kick", { baseId: leaving.id }) },
        { way: "disband", leave: (_, leader) => leader.post("/disband") },
    ])("leaves from its join: $way", async ({ leave }) => {
        const [app, ahead] = [await server(0), await server(AHEAD_MS)];
        const [leader, joining] = [await foundPlayer(app), await foundPlayer(app)];
        const allianceId = await allianceOf(leader);
        await joining.post("/request", { allianceId });
        const approval = { baseId: joining.id };
        expect((await leader.send("POST", "/approve", approval, ahead)).statusCode).toBe(200);

        expect((await leave(joining, leader)).statusCode).toBe(200);

        const joinedAt = addMilliseconds(state.now, AHEAD_MS);
        expect(await stintsOf(joining)).toMatchObject([{ joinedAt, leftAt: joinedAt }]);
        expect(departures).toMatchObject([{ allianceId, at: joinedAt }]);
    });

    it("doesn't hold back another member who leaves", async () => {
        const [app, ahead] = [await server(0), await server(AHEAD_MS)];
        const [leader, leaving, joining] = [
            await foundPlayer(app),
            await foundPlayer(app),
            await foundPlayer(app),
        ];
        const allianceId = await allianceOf(leader, leaving);
        await joining.post("/request", { allianceId });
        const approval = { baseId: joining.id };
        expect((await leader.send("POST", "/approve", approval, ahead)).statusCode).toBe(200);

        expect((await leaving.post("/leave")).statusCode).toBe(200);

        expect(departures).toMatchObject([{ allianceId, at: state.now }]);
    });
});

/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
function randomFrom(seed: number) {
    let random = seed;
    return (limit: number) => {
        random = (Math.imul(random, 1_103_515_245) + 12_345) & 0x7fffffff;
        return Math.floor((random / 0x80000000) * limit);
    };
}

const STEPS = 150;
/** The most that servers' clocks may be apart is 5 seconds: each is half of it off. */
const SKEW_MS = 2500;

it.each([1, 2, 3])(
    "has no base in two alliances, whoever comes and goes (seed %i)",
    async (seed) => {
        const random = randomFrom(seed);
        const pick = <T>(list: ReadonlyArray<T>) => list[random(list.length)];
        const servers = [await server(-SKEW_MS), await server(SKEW_MS)];
        const players: Array<Player> = [];
        while (players.length < 6) {
            players.push(await foundPlayer(servers[0]));
        }
        const allianceIds: Array<string> = [];

        /** One change by a random player on a random server; most rules may refuse it. */
        const change = async () => {
            const [player, other] = [pick(players), pick(players)];
            const allianceId = allianceIds.length > 0 ? pick(allianceIds.slice(-4)) : null;
            // Drawn first, as the changes of a step run at the same time.
            const [first, second]: Array<FastifyInstance> = [pick(servers), pick(servers)];
            const found = async () => {
                const name = `A ${crypto.randomUUID().slice(0, 8)}`;
                const founded = await player.send("POST", "", { name }, first);
                if (founded.statusCode === 201) {
                    allianceIds.push(founded.json<AllianceView>().id);
                    await player.send("PATCH", "/join-settings", { joinPolicy: "open" }, second);
                }
                return founded;
            };
            const join = () => player.send("POST", "/join", { allianceId }, first);
            const leave = () => player.send("POST", "/leave", undefined, first);
            const changes = [
                found,
                join,
                join,
                async () => {
                    await player.send("POST", "/request", { allianceId }, first);
                    return other.send("POST", "/approve", { baseId: player.id }, second);
                },
                async () => {
                    await other.send("POST", "/sent-invites", { baseId: player.id }, first);
                    return player.send("POST", "/invites/accept", { allianceId }, second);
                },
                leave,
                leave,
                () => player.send("POST", "/kick", { baseId: other.id }, first),
                () => player.send("POST", "/disband", undefined, first),
            ];
            return (allianceId ? pick(changes) : found)();
        };

        for (let step = 0; step < STEPS; step += 1) {
            const answers = await Promise.all(Array.from({ length: 1 + random(3) }, change));
            for (const { statusCode, body } of answers) {
                expect(statusCode, body).toBeLessThan(500);
            }
            state.now = addMilliseconds(state.now, random(1000));
        }

        const stints = await allStints();
        const backwards = stints.filter(({ joinedAt, leftAt }) => leftAt && leftAt < joinedAt);
        expect(backwards).toEqual([]);
        const overlapping = stints.filter((stint) =>
            stints.some(
                (other) =>
                    other !== stint &&
                    other.baseId === stint.baseId &&
                    other.joinedAt < (stint.leftAt ?? Infinity) &&
                    stint.joinedAt < (other.leftAt ?? Infinity)
            )
        );
        expect(overlapping).toEqual([]);
        // Enough happened, and some of it by a clock behind right after one ahead.
        expect(stints.length).toBeGreaterThan(30);
        const ends = new Set(stints.map(({ baseId, leftAt }) => `${baseId} ${leftAt?.getTime()}`));
        const moved = stints.filter(({ baseId, joinedAt }) =>
            ends.has(`${baseId} ${joinedAt.getTime()}`)
        );
        expect(moved.length).toBeGreaterThan(0);
    }
);
