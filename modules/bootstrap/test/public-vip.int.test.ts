import { rm } from "node:fs/promises";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type ChatMessageView,
    type ProfileView,
} from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

/** A number no id, time or tile of an answer has by chance, so that the points can be found. */
const TOKEN_POINTS = 7_770_777;

const levels = [
    { points: 0 },
    { points: TOKEN_POINTS },
    { points: 2 * TOKEN_POINTS },
    { points: 3 * TOKEN_POINTS },
];
const files = {
    resources: [{ id: "food", defaultStorage: 100, starting: 50 }],
    buildings: [],
    base: { scoutSpeed: 3600, grants: { scouts: 1 } },
    items: [{ id: "vip-token", effect: { type: "vipPoints", amount: TOKEN_POINTS } }],
    chat: { world: { postIntervalSeconds: 0 } },
    store: [{ id: "token", currency: "food", price: 1, reward: { items: { "vip-token": 1 } } }],
};
const withoutVip = { resources: files.resources, buildings: [], base: files.base };

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: ReturnType<typeof connect>;
let databaseUrl: string;

beforeAll(async () => {
    postgres = await startPostgres();
    databaseUrl = await postgres.createDatabase();
    database = connect(databaseUrl);
    await runMigrations(database.db);
    await openFirstWorld(database.db, now);
});

afterAll(async () => {
    await database?.close();
    await postgres?.stop();
});

/** A server of a pack with these files, on the shared database, as after a pack update. */
async function serverWith(packFiles: object, pool: Connection["db"] = database.db) {
    const directory = await createPack({ ...packFiles });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(pool),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        const server = withActionKeys(buildApi(services, TEST_API));
        onTestFinished(() => server.close());
        return server;
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
}

const publicServer = (pool?: Connection["db"]) =>
    serverWith({ ...files, vip: { public: true, levels } }, pool);

/** A public pack whose levels after 0 start at `points`. */
const publicLadder = (...points: Array<number>) => ({
    ...files,
    vip: { public: true, levels: [0, ...points].map((at) => ({ points: at })) },
});

async function foundPlayer(server: FastifyInstance) {
    const { headers } = await createAccount(server);
    const send = async (
        method: "GET" | "POST" | "PATCH",
        url: string,
        { payload, on = server }: { payload?: object; on?: FastifyInstance } = {}
    ) => {
        const response = await on.inject({ method, url, headers, payload });
        expect(response.statusCode, response.body).toBeLessThan(300);
        return response;
    };
    const founded = (await send("POST", "/bases")).json<{ id: string; homeWorldId: string }>();
    const root = `/bases/${founded.id}`;

    return {
        id: founded.id,
        worldId: founded.homeWorldId,
        root,
        send,
        /** Buys and uses a token, which is worth one level of `levels`. */
        async levelUp() {
            await send("POST", `${root}/store/token/purchase`);
            await send("POST", `${root}/items/vip-token/use`);
        },
    };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;

async function foundAlliance(leader: Player): Promise<string> {
    const name = `A ${crypto.randomUUID().slice(0, 8)}`;
    const created = await leader.send("POST", `${leader.root}/alliance`, { payload: { name } });
    return created.json<{ id: string }>().id;
}

/** `player`'s profile on every route that shows it to `viewer` through `on`. */
async function shownTo(viewer: Player, player: Player, allianceId: string, on?: FastifyInstance) {
    const read = async (url: string) => (await viewer.send("GET", url, { on })).json();
    // Every route shows the same but for `shielded`, which only the profile's own has.
    const { shielded, ...profile } = await read(`${player.root}/profile`);
    expect(shielded).toBe(false);
    const { bases } = await read(`/map?worldId=${player.worldId}`);
    const { members } = await read(`/alliances/${allianceId}`);

    return {
        profile,
        map: bases.find(({ id }: { id: string }) => id === player.id).profile,
        roster: members.find(({ baseId }: { baseId: string }) => baseId === player.id).profile,
    } satisfies Record<string, ProfileView>;
}

/** `player`'s profile on every route that shows it to the player only. */
async function shownToOwner(player: Player, on?: FastifyInstance) {
    const own = (await player.send("GET", "/accounts/me/bases", { on })).json();
    const { alliance } = (await player.send("GET", `${player.root}/alliance`, { on })).json();
    const changed = await player.send("PATCH", `${player.root}/profile`, { payload: {}, on });

    return {
        bases: own.bases[0].profile,
        alliance: alliance.members[0].profile,
        changed: changed.json(),
    } satisfies Record<string, ProfileView>;
}

it("shows no level in a pack without VIP or one that doesn't make it public", async () => {
    const [player, viewer] = [
        await foundPlayer(await publicServer()),
        await foundPlayer(await publicServer()),
    ];
    const allianceId = await foundAlliance(player);
    await player.levelUp();

    for (const pack of [
        withoutVip,
        { ...files, vip: { levels } },
        { ...files, vip: { public: false, levels } },
    ]) {
        const server = await serverWith(pack);
        const expected = {
            baseId: player.id,
            name: expect.any(String),
            avatar: "default",
            frame: null,
            motto: null,
            allianceTag: null,
            power: 0,
        };
        const shown = {
            ...(await shownTo(viewer, player, allianceId, server)),
            ...(await shownToOwner(player, server)),
        };
        for (const [route, profile] of Object.entries(shown)) {
            expect(profile, route).toStrictEqual(expected);
        }
    }
});

it("leaves the level out of the alliance browser in a public pack", async () => {
    const player = await foundPlayer(await publicServer());
    const allianceId = await foundAlliance(player);
    await player.levelUp();

    const { alliances } = (await player.send("GET", `${player.root}/alliances`)).json();

    const { leader } = alliances.find(({ id }: { id: string }) => id === allianceId);
    expect(leader.profile).toMatchObject({ baseId: player.id });
    expect(leader.profile).not.toHaveProperty("vipLevel");
});

it("shows the live level in a public pack, from 0, and by the ladder of a newer pack", async () => {
    const server = await publicServer();
    const [player, viewer] = [await foundPlayer(server), await foundPlayer(server)];
    const allianceId = await foundAlliance(player);
    const levelsShown = async (on = server) => {
        const shown = {
            ...(await shownTo(viewer, player, allianceId, on)),
            ...(await shownToOwner(player, on)),
        };
        return new Set(Object.values(shown).map(({ vipLevel }) => vipLevel));
    };

    expect(await levelsShown()).toEqual(new Set([0]));
    await player.levelUp();
    expect(await levelsShown()).toEqual(new Set([1]));
    await player.levelUp();
    expect(await levelsShown()).toEqual(new Set([2]));

    // The same points on ladders of newer packs: higher thresholds, then lower ones and a new top.
    const harder = await serverWith(
        publicLadder(TOKEN_POINTS, 2 * TOKEN_POINTS + 1, 3 * TOKEN_POINTS)
    );
    const longer = await serverWith(publicLadder(1, 2, 3, 4));
    expect(await levelsShown(harder)).toEqual(new Set([1]));
    expect(await levelsShown(longer)).toEqual(new Set([4]));
});

it("keeps the level a message was posted with, and shows it only in a public pack", async () => {
    const vip = { levels };
    const privateServer = await serverWith({ ...files, vip });
    const server = await publicServer();
    const [player, viewer] = [await foundPlayer(server), await foundPlayer(server)];
    const url = `${player.root}/chat/world/messages`;
    const post = async (text: string, on?: FastifyInstance) =>
        (await player.send("POST", url, { payload: { text }, on })).json<ChatMessageView>();
    const levelsRead = async (on?: FastifyInstance) => {
        const read = await viewer.send("GET", `${viewer.root}/chat/world/messages`, { on });
        return read
            .json<{ messages: Array<ChatMessageView> }>()
            .messages.filter(({ authorBaseId }) => authorBaseId === player.id)
            .map(({ text, author }) => [text, "vipLevel" in author ? author.vipLevel : "absent"]);
    };

    expect((await post("private", privateServer)).author).not.toHaveProperty("vipLevel");
    expect((await post("new")).author.vipLevel).toBe(0);
    await player.levelUp();
    expect((await post("levelled")).author.vipLevel).toBe(1);
    await player.levelUp();

    const kept = [
        ["private", "absent"],
        ["new", 0],
        ["levelled", 1],
    ];
    expect(await levelsRead()).toEqual(kept);
    // A newer pack's ladder counts for the level now, not for one already posted.
    expect(await levelsRead(await serverWith(publicLadder(1, 2, 3, 4)))).toEqual(kept);
    expect(await levelsRead(privateServer)).toEqual(kept.map(([text]) => [text, "absent"]));
});

it("never shows another player the points, and leaves reports without the level", async () => {
    const server = await publicServer();
    const [player, viewer] = [await foundPlayer(server), await foundPlayer(server)];
    const allianceId = await foundAlliance(player);
    await player.levelUp();
    const own = await player.send("GET", `${player.root}/vip`);
    expect(own.json()).toMatchObject({ level: 1, points: TOKEN_POINTS });

    const message = { payload: { text: "Hello" } };
    await player.send("POST", `${player.root}/chat/world/messages`, message);
    const scouting = { payload: { baseId: player.id } };
    await viewer.send("POST", `${viewer.root}/scouts`, scouting);
    now = addSeconds(now, 3600);
    const inbox = await viewer.send("GET", `${viewer.root}/reports`);
    const [report] = inbox.json().reports;
    expect(report.payload.profiles[player.id]).toStrictEqual({
        name: expect.any(String),
        avatar: "default",
        allianceTag: null,
    });

    for (const url of [
        `${player.root}/profile`,
        `/map?worldId=${player.worldId}`,
        `/alliances/${allianceId}`,
        `${viewer.root}/reports`,
        `${viewer.root}/chat/world/messages`,
    ]) {
        const { body } = await viewer.send("GET", url);
        expect(body, url).toContain(player.id);
        expect(body, url).not.toContain(String(TOKEN_POINTS));
        expect(body, url).not.toMatch(/points/i);
    }
});

it("reads the map and a roster with as many queries for four public bases as for one", async () => {
    const pool = connectForTest(databaseUrl);
    let queries = 0;
    pool.$client.on("connect", (client) => {
        const send = client.query.bind(client);
        vi.spyOn(client, "query").mockImplementation((...sent: Parameters<typeof send>) => {
            queries += 1;
            return send(...sent);
        });
    });
    const server = await publicServer(pool);
    const leader = await foundPlayer(server);
    const allianceId = await foundAlliance(leader);
    const urls = [`/map?worldId=${leader.worldId}`, `/alliances/${allianceId}`];
    const count = async () => {
        const counts = [];
        for (const url of urls) {
            queries = 0;
            await leader.send("GET", url);
            counts.push(queries);
        }
        return counts;
    };

    const alone = await count();
    for (let joined = 0; joined < 3; joined += 1) {
        const member = await foundPlayer(server);
        const payload = { allianceId };
        await member.send("POST", `${member.root}/alliance/request`, { payload });
        const approval = { payload: { baseId: member.id } };
        await leader.send("POST", `${leader.root}/alliance/approve`, approval);
    }

    expect(Math.min(...alone)).toBeGreaterThan(0);
    expect(await count()).toEqual(alone);
});
