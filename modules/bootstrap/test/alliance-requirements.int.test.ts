import { rm } from "node:fs/promises";

import type { AllianceView, JoinRequestView } from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import type { Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { allianceOf, foundPlayer, memberIds, type Player } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { inAllianceLockOrder } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** What a new base has: its hall. */
const STARTING_POWER = 10;
const GUARD_POWER = 5;
const GUARD_SECONDS = 10;
const SIZE = 3;

let now = new Date("2026-01-01T00:00:00Z");
/** How far the clock goes on each time it is read. */
let tickMs = 0;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    const directory = await createPack({
        resources: [{ id: "supply", starting: 0, defaultStorage: 100 }],
        buildings: [
            {
                id: "hall",
                startingLevel: 1,
                levels: [{ buildSeconds: 0, power: STARTING_POWER }],
            },
        ],
        units: [
            {
                id: "guard",
                trainSeconds: GUARD_SECONDS,
                trainedIn: "hall",
                power: GUARD_POWER,
            },
        ],
        base: {
            allianceSize: SIZE,
            allianceRanks: [
                { id: "member" },
                { id: "gatekeeper", permissions: ["editJoinSettings"] },
            ],
        },
    });
    try {
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            clock: { now: () => (now = new Date(now.getTime() + tickMs)) },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

beforeEach(() => {
    database = connectForTest(databaseUrl);
});

const players = (count: number) =>
    Promise.all(Array.from({ length: count }, () => foundPlayer(app)));

const change = (player: Player, settings: object) =>
    player.send("PATCH", "/join-settings", settings);

const setMinPower = (player: Player, minPower: number | null) =>
    change(player, { requirements: { minPower } });

/** An open alliance of `leader` and the `others` that asks for `minPower`. */
async function allianceFor(minPower: number | null, leader: Player, ...others: Array<Player>) {
    const allianceId = await allianceOf(leader, ...others);
    const set = await change(leader, { joinPolicy: "open", requirements: { minPower } });
    expect(set.statusCode, set.body).toBe(200);

    return allianceId;
}

/** Starts the training of one guard, which ends GUARD_SECONDS later. */
async function trainGuard({ id, headers }: Player) {
    const answer = await app.inject({
        method: "POST",
        url: `/bases/${id}/training`,
        headers,
        payload: { unitId: "guard", count: 1 },
    });
    expect(answer.statusCode, answer.body).toBeLessThan(300);
}

/** The base's power as its last save stored it, and up to when that save settled it. */
async function stored({ id }: Player) {
    const { rows } = await database.execute<{ power: string; savedTo: string }>(
        `select power::text, resources_at as "savedTo" from bases where id = '${id}'`
    );
    return { power: Number(rows[0].power), savedTo: new Date(rows[0].savedTo) };
}

/** What a player's own alliance route shows: its alliance's id, and the one it asked to join. */
async function standing(player: Player) {
    const { alliance, request } = (await player.get()).json<{
        alliance: AllianceView | null;
        request: JoinRequestView | null;
    }>();
    return { allianceId: alliance?.id ?? null, askedId: request?.allianceId ?? null };
}

describe("the requirements", () => {
    it("are none at first, and the leader or an editJoinSettings rank sets them", async () => {
        const [leader, gatekeeper, member, outsider] = await players(4);
        const allianceId = await allianceOf(leader, gatekeeper, member);
        await leader.post("/rank", { baseId: gatekeeper.id, rankId: "gatekeeper" });
        const shown = async () => {
            const { headers } = outsider;
            const inPublic = await app.inject({ url: `/alliances/${allianceId}`, headers });
            const { joinPolicy, requirements } = inPublic.json<AllianceView>();
            const own = (await member.get()).json<{ alliance: AllianceView }>().alliance;
            expect(own).toMatchObject({ joinPolicy, requirements });
            return { joinPolicy, requirements };
        };
        expect(await shown()).toEqual({ joinPolicy: "request", requirements: { minPower: null } });

        expect((await setMinPower(member, 5)).json().error).toBe("NOT_PERMITTED");
        expect((await setMinPower(outsider, 5)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await setMinPower(gatekeeper, 5)).json()).toMatchObject({
            id: allianceId,
            joinPolicy: "request",
            requirements: { minPower: 5 },
        });
        expect(await shown()).toEqual({ joinPolicy: "request", requirements: { minPower: 5 } });

        // What is left out stays as it is.
        for (const settings of [{ joinPolicy: "open" }, { requirements: {} }, {}]) {
            expect((await change(leader, settings)).statusCode).toBe(200);
            expect(await shown()).toEqual({ joinPolicy: "open", requirements: { minPower: 5 } });
        }
        for (const minPower of [Number.MAX_SAFE_INTEGER, 0, null]) {
            expect((await setMinPower(leader, minPower)).statusCode).toBe(200);
            expect(await shown()).toEqual({ joinPolicy: "open", requirements: { minPower } });
        }
    });

    it.each([
        { minPower: -1 },
        { minPower: 1.5 },
        { minPower: "5" },
        { minPower: Number.MAX_SAFE_INTEGER + 1 },
        { minPower: 5, minLevel: 3 },
        null,
        5,
    ])("can't be %j", async (requirements) => {
        const [leader] = await players(1);
        await allianceFor(7, leader);

        expect((await change(leader, { requirements })).statusCode).toBe(400);

        const { alliance } = (await leader.get()).json<{ alliance: AllianceView }>();
        expect(alliance.requirements).toEqual({ minPower: 7 });
    });
});

describe.each(["join", "request"])("a %s", (path) => {
    it("needs the least power, and changes nothing below it", async () => {
        const [leader, applicant] = await players(2);
        const allianceId = await allianceFor(STARTING_POWER + 1, leader);
        const before = await stored(applicant);
        now = addSeconds(now, 1);

        const refused = await applicant.post(`/${path}`, { allianceId });

        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("REQUIREMENTS_NOT_MET");
        expect(await standing(applicant)).toEqual({ allianceId: null, askedId: null });
        expect(await stored(applicant)).toEqual(before);

        await setMinPower(leader, STARTING_POWER);
        const taken = await applicant.post(`/${path}`, { allianceId });
        expect(taken.statusCode, taken.body).toBe(200);
        expect(await standing(applicant)).toEqual(
            path === "join"
                ? { allianceId, askedId: null }
                : { allianceId: null, askedId: allianceId }
        );
    });

    it("counts what the base has once it is settled, and saves it", async () => {
        const [leader, applicant] = await players(2);
        const needed = STARTING_POWER + GUARD_POWER;
        const allianceId = await allianceFor(needed, leader);
        await trainGuard(applicant);

        now = addSeconds(now, GUARD_SECONDS - 1);
        const early = await applicant.post(`/${path}`, { allianceId });
        expect(early.json().error).toBe("REQUIREMENTS_NOT_MET");

        now = addSeconds(now, 1);
        expect((await stored(applicant)).power).toBe(STARTING_POWER);
        const taken = await applicant.post(`/${path}`, { allianceId });
        expect(taken.statusCode, taken.body).toBe(200);
        expect(await stored(applicant)).toEqual({ power: needed, savedTo: now });
    });

    it("doesn't count power that is only stored from before", async () => {
        const [leader, applicant] = await players(2);
        const allianceId = await allianceFor(STARTING_POWER + 1, leader);
        await database.execute(`update bases set power = 1000 where id = '${applicant.id}'`);

        const refused = await applicant.post(`/${path}`, { allianceId });

        expect(refused.json().error).toBe("REQUIREMENTS_NOT_MET");
    });

    it.each([null, 0])("neither settles nor saves the base for %j", async (minPower) => {
        const [leader, applicant] = await players(2);
        const allianceId = await allianceFor(minPower, leader);
        const before = await stored(applicant);
        now = addSeconds(now, 1);

        expect((await applicant.post(`/${path}`, { allianceId })).statusCode).toBe(200);

        expect(await stored(applicant)).toEqual(before);
    });

    it("waits for a raise of the least power, and is refused", async () => {
        const [leader, applicant] = await players(2);
        const allianceId = await allianceFor(null, leader);

        const [raised, refused] = await inAllianceLockOrder(database, allianceId, [
            () => setMinPower(leader, STARTING_POWER + 1),
            () => applicant.post(`/${path}`, { allianceId }),
        ]);

        expect(raised.statusCode).toBe(200);
        expect(refused.json().error).toBe("REQUIREMENTS_NOT_MET");
        expect(await standing(applicant)).toEqual({ allianceId: null, askedId: null });
    });

    it("hears of every other reason first", async () => {
        const [leader, second, third, weak] = await players(4);
        const allianceId = await allianceFor(STARTING_POWER + 1, leader, second, third);
        const refusal = async () => (await weak.post(`/${path}`, { allianceId })).json().error;

        // A full alliance still takes requests.
        expect(await refusal()).toBe(path === "join" ? "ALLIANCE_FULL" : "REQUIREMENTS_NOT_MET");
        await change(leader, { joinPolicy: "closed" });
        expect(await refusal()).toBe("ALLIANCE_CLOSED");
    });
});

it("saves a base that joins up to its join at most, also while the clock goes on", async () => {
    const [leader, applicant] = await players(2);
    const allianceId = await allianceFor(STARTING_POWER, leader);
    tickMs = 1;
    onTestFinished(() => {
        tickMs = 0;
    });

    const joined = await applicant.post("/join", { allianceId });

    expect(joined.statusCode, joined.body).toBe(200);
    const { joinedAt } = joined
        .json<AllianceView>()
        .members.find(({ baseId }) => baseId === applicant.id)!;
    expect((await stored(applicant)).savedTo).toEqual(new Date(joinedAt));
});

it("an approval and an invite let in a base below the least power", async () => {
    const [leader, asking, invited] = await players(3);
    const allianceId = await allianceOf(leader);
    await asking.post("/request", { allianceId });
    await setMinPower(leader, STARTING_POWER + 1);
    expect((await leader.post("/sent-invites", { baseId: invited.id })).statusCode).toBe(201);

    expect((await leader.post("/approve", { baseId: asking.id })).statusCode).toBe(200);
    expect((await invited.post("/invites/accept", { allianceId })).statusCode).toBe(200);

    expect(await memberIds(app, allianceId, leader)).toEqual(
        [leader.id, asking.id, invited.id].toSorted()
    );
});

it("a raise leaves the requests that wait, and asking again is checked", async () => {
    const [leader, other, asking] = await players(3);
    const [allianceId, stricter] = [
        await allianceOf(leader),
        await allianceFor(STARTING_POWER + 1, other),
    ];
    await asking.post("/request", { allianceId });

    await setMinPower(leader, STARTING_POWER + 1);

    expect(await asking.reports("alliance.requestDropped")).toEqual([]);
    // Neither refusal touches the request it has.
    for (const refusing of [allianceId, stricter]) {
        const refused = await asking.post("/request", { allianceId: refusing });
        expect(refused.json().error).toBe("REQUIREMENTS_NOT_MET");
        expect(await standing(asking)).toEqual({ allianceId: null, askedId: allianceId });
    }
    expect((await leader.post("/approve", { baseId: asking.id })).statusCode).toBe(200);
});
