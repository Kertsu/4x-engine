import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { addSeconds, type Base, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const files = {
    resources: [{ id: "food", starting: 1000, defaultStorage: 1000 }],
    buildings: [
        {
            id: "hall",
            startingLevel: 1,
            levels: [
                { buildSeconds: 0, power: 10 },
                { buildSeconds: 600, power: 25 },
            ],
        },
    ],
    units: [
        {
            id: "guard",
            trainSeconds: 10,
            trainedIn: "hall",
            stats: { hp: 10, atk: 5 },
            power: 0.1,
        },
        { id: "giant", trainSeconds: 10, trainedIn: "hall", power: 0.2 },
    ],
    chat: { direct: {} },
    base: { allianceBuildHelp: { secondsPerHelp: 60, maxHelpers: 5 } },
};

const start = new Date("2026-01-01T00:00:00Z");
let now = start;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: Connection;
let databaseUrl: string;
let app: FastifyInstance;
let pack: ContentPack;

/** A server of a pack with these files, on the shared database. */
async function serverWith(changed: object) {
    const directory = await createPack({ ...files, ...changed });
    try {
        const server = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            maintenanceToken: "maintenance",
            clock: { now: () => now },
        });
        return { server, pack: loadContentPack(directory) };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    ({ server: app, pack } = await serverWith({}));
    database = connect(databaseUrl);
});

afterAll(async () => {
    await database?.close();
    await app?.close();
    await postgres?.stop();
});

/** The columns as they are, the number as Postgres writes it. */
async function stored({ id }: Player) {
    const { rows } = await database.db.execute<{ power: string; asOf: Date; savedTo: Date }>(
        `select power::text, power_as_of as "asOf", resources_at as "savedTo"
        from bases where id = '${id}'`
    );
    const [{ power, asOf, savedTo }] = rows;
    return { power, asOf: new Date(asOf), savedTo: new Date(savedTo) };
}

async function post(player: Player, path: string, payload: object = {}, on = app) {
    const answer = await on.inject({
        method: "POST",
        url: `/bases/${player.id}${path}`,
        headers: player.headers,
        payload,
    });
    expect(answer.statusCode, answer.body).toBeLessThan(300);
    return answer.body === "" ? null : answer.json();
}

/** Settles the base and saves it. */
const save = async (player: Player, on = app) => {
    const { id, headers } = player;
    const answer = await on.inject({ url: `/bases/${id}/quests`, headers });
    expect(answer.statusCode, answer.body).toBe(200);
};

/** Saves these changes to the base, with the power of `pack` as a server does. */
const change = ({ id }: Player, changes: (base: Base) => Partial<Base>) =>
    new PgUnitOfWork(database.db, undefined, undefined, pack).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, ...changes(base) });
    });

it("stores the power of a new base, and of each save up to the time it is settled to", async () => {
    const player = await foundPlayer(app);
    expect(await stored(player)).toEqual({ power: "10", asOf: now, savedTo: now });

    await post(player, "/training", { unitId: "guard", count: 3 });
    expect((await stored(player)).power).toBe("10");
    now = addSeconds(now, 30);
    // Nobody saves it, so it lags.
    expect((await stored(player)).power).toBe("10");
    await save(player);
    // 0.1 three times, and as text: nothing but these digits is stored.
    expect(await stored(player)).toEqual({ power: "10.3", asOf: now, savedTo: now });
});

it("follows a save that another player's action causes", async () => {
    const [builder, helper] = [await foundPlayer(app), await foundPlayer(app)];
    await allianceOf(builder, helper);
    await post(builder, "/training", { unitId: "giant", count: 5 });
    await post(builder, "/builds", { buildingId: "hall" });
    const request = await post(builder, "/alliance/build-help", {
        buildingId: "hall",
        targetLevel: 2,
    });

    now = addSeconds(now, 60);
    expect((await stored(builder)).power).toBe("10");
    await post(helper, `/alliance/build-help/${request.id}/help`);
    expect(await stored(builder)).toEqual({ power: "11", asOf: now, savedTo: now });
});

it("follows a save by maintenance", async () => {
    const [sender, host] = [await foundPlayer(app), await foundPlayer(app)];
    await change(sender, () => ({
        units: { guard: 10 },
        trainingQueue: [
            { id: randomUUID(), unitId: "guard", count: 10, startedAt: now, endsAt: now },
        ],
    }));
    expect((await stored(sender)).power).toBe("11");
    // A deployment that came home long ago, which only the sender's save can note.
    const army = { guard: 5 };
    const home = addSeconds(now, 120);
    await new PgUnitOfWork(database.db).run(({ reinforcements }) =>
        reinforcements.insert({
            id: randomUUID(),
            senderBaseId: sender.id,
            hostBaseId: host.id,
            army,
            modifiers: [],
            startedAt: now,
            arrivesAt: addSeconds(now, 60),
            recall: { at: addSeconds(now, 60), returnsAt: home },
            arrived: true,
            returned: false,
            defences: [],
        })
    );

    now = addSeconds(now, 30 * 86_400);
    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.statusCode, pruned.body).toBe(200);
    expect(await stored(sender)).toEqual({ power: "12.5", asOf: now, savedTo: now });
});

it("adds up exactly over bases, in whatever order", async () => {
    const [one, other] = [await foundPlayer(app), await foundPlayer(app)];
    await change(one, () => ({ units: { guard: 1 }, buildings: {} }));
    await change(other, () => ({ units: { giant: 1 }, buildings: {} }));
    const { rows } = await database.db.execute(
        `select sum(power)::text as sum from bases where id in ('${one.id}', '${other.id}')`
    );
    expect(rows).toEqual([{ sum: "0.3" }]);
});

const read = async (reader: Player, url: string) => {
    const answer = await app.inject({ url, headers: reader.headers });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
};

/** The power of `player` everywhere its profile is shown to itself or to `viewer`, an ally. */
async function shown(player: Player, viewer: Player, allianceId: string) {
    const { rows } = await database.db.execute<{ id: string }>("select id from worlds");
    const isPlayer = (entry: { id?: string; baseId?: string; otherBaseId?: string }) =>
        [entry.id, entry.baseId, entry.otherBaseId].includes(player.id);
    const profiles = {
        profile: await read(viewer, `/bases/${player.id}/profile`),
        map: (await read(viewer, `/map?worldId=${rows[0].id}`)).bases.find(isPlayer).profile,
        roster: (await read(viewer, `/alliances/${allianceId}`)).members.find(isPlayer).profile,
        alliance: (await read(viewer, `/bases/${viewer.id}/alliance`)).alliance.members.find(
            isPlayer
        ).profile,
        browser: (await read(viewer, `/bases/${viewer.id}/alliances`)).alliances.find(
            ({ id }: { id: string }) => id === allianceId
        ).leader.profile,
        thread: (await read(viewer, `/bases/${viewer.id}/chat/direct`)).threads.find(isPlayer)
            .profile,
        own: (await read(player, "/accounts/me/bases")).bases[0].profile,
    };

    return new Set(Object.values(profiles).map(({ power }) => power));
}

it("shows the stored power in every profile, also while it lags", async () => {
    const [player, viewer] = [await foundPlayer(app), await foundPlayer(app)];
    const allianceId = await allianceOf(player, viewer);
    await post(player, `/chat/direct/${viewer.id}/messages`, { text: "hello" });
    expect(await shown(player, viewer, allianceId)).toEqual(new Set([10]));

    await post(player, "/training", { unitId: "guard", count: 3 });
    now = addSeconds(now, 30);
    expect(await shown(player, viewer, allianceId)).toEqual(new Set([10]));

    // The answer to a change of the profile has the power that it saves.
    const changed = await app.inject({
        method: "PATCH",
        url: `/bases/${player.id}/profile`,
        headers: player.headers,
        payload: {},
    });
    expect(changed.json()).toMatchObject({ power: 10.3 });
    expect(await shown(player, viewer, allianceId)).toEqual(new Set([10.3]));
});

/** An alliance's power, the same wherever `viewer`, a member, reads it. */
async function alliancePower(viewer: Player, allianceId: string) {
    const views = [
        await read(viewer, `/alliances/${allianceId}`),
        (await read(viewer, `/bases/${viewer.id}/alliance`)).alliance,
        (await read(viewer, `/bases/${viewer.id}/alliances`)).alliances.find(
            ({ id }: { id: string }) => id === allianceId
        ),
    ];
    const powers = new Set(views.map(({ power }) => power));
    expect(powers.size).toBe(1);
    return [...powers][0];
}

/** Gives the base this power: its hall is gone, and each guard is worth 0.1. */
const withGuards = (player: Player, guard: number) =>
    change(player, () => ({ units: { guard }, buildings: {} }));

it("gives an alliance the sum of its members' power, also after a join, a leave and a kick", async () => {
    const [leader, member, leaver] = [
        await foundPlayer(app),
        await foundPlayer(app),
        await foundPlayer(app),
    ];
    await withGuards(leader, 1);
    await withGuards(member, 2);
    await withGuards(leaver, 40);

    const created = await post(leader, "/alliance", { name: "Adding Up" });
    expect(created.power).toBe(0.1);
    const admit = async (player: Player) => {
        await post(player, "/alliance/request", { allianceId: created.id });
        return post(leader, "/alliance/approve", { baseId: player.id });
    };
    // As doubles, 0.1 and 0.2 make 0.30000000000000004.
    expect((await admit(member)).power).toBe(0.3);
    expect(await alliancePower(leader, created.id)).toBe(0.3);
    expect((await admit(leaver)).power).toBe(4.3);

    await withGuards(member, 25);
    expect(await alliancePower(leader, created.id)).toBe(6.6);

    await post(leaver, "/alliance/leave");
    expect(await alliancePower(leader, created.id)).toBe(2.6);

    const kicked = await post(leader, "/alliance/kick", { baseId: member.id });
    expect(kicked.power).toBe(0.1);
    expect(await alliancePower(leader, created.id)).toBe(0.1);
});

it("has no power in the profiles that a report keeps", async () => {
    const [attacker, target] = [await foundPlayer(app), await foundPlayer(app)];
    await change(attacker, () => ({ units: { guard: 10 } }));
    await post(attacker, "/marches", { baseId: target.id, army: { guard: 5 } });
    now = addSeconds(now, 86_400);

    const [{ payload }] = await attacker.reports("march.fought");
    expect(Object.keys(Object(payload.profiles)[target.id])).toEqual([
        "name",
        "avatar",
        "allianceTag",
    ]);
});

// Last: the server of the other tests is outdated once a new pack is active.
it("counts by a new pack from each base's next save on", async () => {
    const [active, idle] = [await foundPlayer(app), await foundPlayer(app)];
    const [hall] = files.buildings;
    const { server } = await serverWith({
        buildings: [{ ...hall, levels: hall.levels.map((level) => ({ ...level, power: 40 })) }],
    });
    onTestFinished(() => server.close());
    expect((await stored(active)).power).toBe("10");

    await save(active, server);
    expect((await stored(active)).power).toBe("40");
    expect((await stored(idle)).power).toBe("10");
});
