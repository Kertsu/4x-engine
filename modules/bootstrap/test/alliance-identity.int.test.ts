import { rm } from "node:fs/promises";

import { buildApi, DevAuthenticator } from "@4x-engine/api";
import { createServices } from "@4x-engine/application";
import { addSeconds, assignWorld } from "@4x-engine/core";
import { connect, PgUnitOfWork, runMigrations, schema } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { withActionKeys } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let now = new Date("2026-01-01T00:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let database: ReturnType<typeof connect>;
let app: FastifyInstance;
/** The same game with alliance tags. */
let tagged: FastifyInstance;

const CHANGE_COOLDOWN_SECONDS = 60;
const CHANGE_COST = 5;

const files = {
    resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
    buildings: [],
    base: {
        allianceRanks: [{ id: "member" }, { id: "editor", permissions: ["editIdentity"] }],
        // A tile a minute: every scout takes at least a minute, longer than the steps before it lands.
        scoutSpeed: 60,
    },
    roles: [{ id: "scout", grants: { scouts: 1 } }],
    profile: { avatars: [{ id: "basic", default: true }], bannedNamePatterns: ["forbidden"] },
};

/** Builds an app on the shared database from the base pack with `overrides` applied. */
async function appWith(overrides: Partial<Record<keyof typeof files | "quests", unknown>> = {}) {
    const directory = await createPack({ ...files, ...overrides });
    try {
        const services = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(database.db),
            authenticator: new DevAuthenticator("test"),
        });
        return withActionKeys(buildApi(services, { adminToken: "admin" }));
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
}

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    database = connect(container.getConnectionUri());
    await runMigrations(database.db);
    app = await appWith();
    tagged = await appWith({
        base: {
            ...files.base,
            allianceTag: {
                minLength: 2,
                maxLength: 4,
                changeCooldownSeconds: CHANGE_COOLDOWN_SECONDS,
                changeCost: { resources: { supply: CHANGE_COST } },
            },
        },
        quests: {
            quests: [
                {
                    id: "retag",
                    reset: "none",
                    steps: [
                        {
                            count: { on: "alliance.tagChanged", points: 1 },
                            target: 5,
                            reward: { resources: { supply: 1 } },
                        },
                    ],
                },
            ],
        },
    });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await tagged?.close();
    await database?.close();
    await container?.stop();
});

async function foundPlayer(api = app) {
    const account = await api.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: `player-${crypto.randomUUID().slice(0, 8)}` },
    });
    const headers = { authorization: `Bearer ${account.json<{ token: string }>().token}` };
    const base = await api.inject({ method: "POST", url: "/bases", headers });
    expect(base.statusCode).toBe(201);
    const { id } = base.json<{ id: string }>();
    const request = (method: "GET" | "POST" | "PATCH" | "DELETE", path = "", payload?: object) =>
        api.inject({
            method,
            url: `/bases/${id}/alliance${path}`,
            headers,
            ...(payload ? { payload } : {}),
        });
    return {
        id,
        headers,
        get: (path = "") => request("GET", path),
        post: (path: string, payload?: object) => request("POST", path, payload),
        editIdentity: (payload: object) => request("PATCH", "/identity", payload),
    };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;

const moveToWorld = (player: Player, worldId: string | null, api = app) =>
    api.inject({
        method: "PUT",
        url: `/admin/bases/${player.id}/world`,
        headers: { authorization: "Bearer admin" },
        payload: { worldId },
    });

/** A distinct alliance name, so tests never share one. */
const allianceName = (prefix: string) => `${prefix} ${crypto.randomUUID().slice(0, 8)}`;

let tagCount = 0;
/** A distinct tag of letters and digits: T1, T2, … */
const nextTag = () => `T${(++tagCount).toString(36).toUpperCase()}`;

async function found(leader: Player, payload: object = {}) {
    const created = await leader.post("", { name: allianceName("Alliance"), ...payload });
    expect(created.statusCode).toBe(201);
    return created.json<{ id: string; name: string; tag: string | null }>();
}

it("founds alliances in the founder's world and admits only bases of that world", async () => {
    const leader = await foundPlayer();
    const sameWorld = await foundPlayer();
    const otherWorld = await foundPlayer();
    const inNoWorld = await foundPlayer();
    for (const player of [leader, sameWorld]) {
        expect((await moveToWorld(player, "red")).statusCode).toBe(200);
    }
    expect((await moveToWorld(otherWorld, "blue")).statusCode).toBe(200);
    const { id: allianceId } = await found(leader);

    expect((await sameWorld.post("/request", { allianceId })).statusCode).toBe(200);
    for (const outsider of [otherWorld, inNoWorld]) {
        const refused = await outsider.post("/request", { allianceId });
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("WRONG_WORLD");
    }

    // Founders in no world found alliances in no world, which only bases in no world join.
    const leaderInNoWorld = await foundPlayer();
    const { id: allianceInNoWorld } = await found(leaderInNoWorld);
    expect((await inNoWorld.post("/request", { allianceId: allianceInNoWorld })).statusCode).toBe(
        200
    );
    expect(
        (await otherWorld.post("/request", { allianceId: allianceInNoWorld })).json().error
    ).toBe("WRONG_WORLD");
});

it("drops a base's request when the base moves to another world", async () => {
    const leader = await foundPlayer();
    const mover = await foundPlayer();
    const { id: allianceId } = await found(leader);
    expect((await mover.post("/request", { allianceId })).statusCode).toBe(200);
    // A base with only a pending request is in no alliance, so the operator may move it.
    expect((await moveToWorld(mover, "green")).statusCode).toBe(200);

    expect((await mover.get()).json()).toEqual({ alliance: null, request: null });
    expect((await leader.get("/requests")).json()).toEqual({ requests: [] });
    const approved = await leader.post("/approve", { baseId: mover.id });
    expect(approved.statusCode).toBe(404);
    expect(approved.json().error).toBe("UNKNOWN_REQUEST");
});

it("refuses to move a base in an alliance to another world", async () => {
    const leader = await foundPlayer();
    const member = await foundPlayer();
    for (const player of [leader, member]) {
        expect((await moveToWorld(player, "amber")).statusCode).toBe(200);
    }
    const { id: allianceId } = await found(leader);
    await member.post("/request", { allianceId });
    expect((await leader.post("/approve", { baseId: member.id })).statusCode).toBe(200);

    for (const worldId of ["violet", null]) {
        const moved = await moveToWorld(member, worldId);
        expect(moved.statusCode).toBe(409);
        expect(moved.json().error).toBe("IN_ALLIANCE");
    }
    expect((await moveToWorld(member, "amber")).json()).toEqual({
        baseId: member.id,
        worldId: "amber",
    });

    now = addSeconds(now, 1);
    expect((await member.post("/leave")).statusCode).toBe(200);
    expect((await moveToWorld(member, "violet")).statusCode).toBe(200);
});

it("reads the requester's world after waiting for its row, so a move just before approval wins", async () => {
    const leader = await foundPlayer();
    const requester = await foundPlayer();
    const { id: allianceId } = await found(leader);
    await requester.post("/request", { allianceId });

    const [approved] = await behindBaseLock(
        database.db,
        requester.id,
        () => [leader.post("/approve", { baseId: requester.id })],
        async (bases) => {
            const base = (await bases.findById(requester.id))!;
            await bases.update(assignWorld(base, "late", now));
        }
    );

    expect(approved.json().error).toBe("WRONG_WORLD");
    // A refusal saves nothing.
    expect((await requester.get()).json()).toMatchObject({
        alliance: null,
        request: { allianceId },
    });
});

it("reads membership after waiting for the base's row, so a founding just before a move wins", async () => {
    const founder = await foundPlayer();

    const [moved] = await behindBaseLock(
        database.db,
        founder.id,
        () => [moveToWorld(founder, "late")],
        async (_bases, { alliances }) =>
            alliances.insert({
                id: crypto.randomUUID(),
                name: allianceName("Racer"),
                worldId: null,
                tag: null,
                identityChangedAt: null,
                description: "",
                leaderBaseId: founder.id,
                members: [{ baseId: founder.id, joinedAt: now, rankId: null, titleId: null }],
                createdAt: now,
            })
    );

    expect(moved.statusCode).toBe(409);
    expect(moved.json().error).toBe("IN_ALLIANCE");
});

it("keeps alliance names unique per world, ignoring case, and frees a disbanded name at once", async () => {
    const name = allianceName("Wolves");
    const [first, second, third, inWorld] = await Promise.all(
        [1, 2, 3, 4].map(() => foundPlayer())
    );
    expect((await moveToWorld(inWorld, "pack")).statusCode).toBe(200);
    expect((await first.post("", { name: `  ${name}  ` })).json().name).toBe(name);

    const taken = await second.post("", { name: name.toUpperCase() });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe("NAME_TAKEN");
    // Another world is another namespace.
    expect((await inWorld.post("", { name })).statusCode).toBe(201);

    expect((await first.post("/disband")).statusCode).toBe(200);
    expect((await third.post("", { name: name.toLowerCase() })).statusCode).toBe(201);
});

it("moderates alliance names with the profile's banned patterns", async () => {
    const leader = await foundPlayer();
    for (const [name, error] of [
        ["Forbidden Few", "NAME_NOT_ALLOWED"],
        ["   ", "INVALID_NAME"],
    ]) {
        const refused = await leader.post("", { name });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error).toBe(error);
    }
});

it("lets the leader or an editIdentity rank rename, freeing the old name at once", async () => {
    const leader = await foundPlayer();
    const member = await foundPlayer();
    const rival = await foundPlayer();
    const { id: allianceId, name: oldName } = await found(leader);
    const { name: rivalName } = await found(rival);
    await member.post("/request", { allianceId });
    now = addSeconds(now, 1);
    await leader.post("/approve", { baseId: member.id });

    const newName = allianceName("Ravens");
    const renamed = await leader.editIdentity({ name: ` ${newName} ` });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ id: allianceId, name: newName });
    // The old name is free at once.
    expect((await found(await foundPlayer(), { name: oldName })).name).toBe(oldName);

    const denied = await member.editIdentity({ name: allianceName("Mine") });
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error).toBe("NOT_PERMITTED");
    await leader.post("/rank", { baseId: member.id, rankId: "editor" });
    expect((await member.editIdentity({ name: newName.toUpperCase() })).json().name).toBe(
        newName.toUpperCase()
    );
    const clash = await member.editIdentity({ name: rivalName.toLowerCase() });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error).toBe("NAME_TAKEN");
    expect((await leader.editIdentity({ name: "forbidden" })).json().error).toBe(
        "NAME_NOT_ALLOWED"
    );
    expect(
        (await app.inject({ url: `/alliances/${allianceId}`, headers: rival.headers })).json().name
    ).toBe(newName.toUpperCase());
});

it("requires a tag at founding when the pack has tags, and refuses one when it has none", async () => {
    const leader = await foundPlayer(tagged);
    for (const payload of [{}, { tag: "A" }, { tag: "A-B" }, { tag: "TOOLONG" }]) {
        const refused = await leader.post("", { name: allianceName("Tagless"), ...payload });
        expect(refused.statusCode).toBe(400);
        expect(refused.json().error).toBe("INVALID_TAG");
    }
    const created = await found(leader, { tag: "aB1" });
    expect(created.tag).toBe("aB1");
    expect((await leader.get()).json().alliance.tag).toBe("aB1");

    const untagged = await foundPlayer();
    expect((await untagged.post("", { name: allianceName("Plain"), tag: "AB" })).json().error).toBe(
        "INVALID_TAG"
    );
    expect((await found(untagged)).tag).toBeNull();
});

it("keeps tags unique per world, ignoring case, and frees a disbanded tag at once", async () => {
    const tag = nextTag();
    const [first, second, third, inWorld] = await Promise.all(
        [1, 2, 3, 4].map(() => foundPlayer(tagged))
    );
    expect((await moveToWorld(inWorld, "pack", tagged)).statusCode).toBe(200);
    await found(first, { tag });

    const taken = await second.post("", { name: allianceName("Copy"), tag: tag.toLowerCase() });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe("TAG_TAKEN");
    expect((await found(inWorld, { tag })).tag).toBe(tag);

    expect((await first.post("/disband")).statusCode).toBe(200);
    expect((await found(third, { tag: tag.toLowerCase() })).tag).toBe(tag.toLowerCase());
});

it("lets the leader or an editIdentity rank change the tag, case-only changes included", async () => {
    const leader = await foundPlayer(tagged);
    const member = await foundPlayer(tagged);
    const { id: allianceId } = await found(leader, { tag: nextTag() });
    const { tag: rivalTag } = await found(await foundPlayer(tagged), { tag: nextTag() });
    await member.post("/request", { allianceId });
    now = addSeconds(now, 1);
    await leader.post("/approve", { baseId: member.id });

    expect((await member.editIdentity({ tag: nextTag() })).json().error).toBe("NOT_PERMITTED");
    const changed = await leader.editIdentity({ tag: "wolf" });
    expect(changed.json()).toMatchObject({ id: allianceId, tag: "wolf" });
    await leader.post("/rank", { baseId: member.id, rankId: "editor" });
    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
    expect((await member.editIdentity({ tag: "WOLF" })).json().tag).toBe("WOLF");
    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
    expect((await member.editIdentity({ tag: rivalTag!.toLowerCase() })).json().error).toBe(
        "TAG_TAKEN"
    );
    expect((await member.editIdentity({ tag: "W F" })).json().error).toBe("INVALID_TAG");
    expect(
        (await app.inject({ url: `/alliances/${allianceId}`, headers: leader.headers })).json().tag
    ).toBe("WOLF");
});

it("charges the acting base once per change, waits out the cooldown and tells every member", async () => {
    const leader = await foundPlayer(tagged);
    const member = await foundPlayer(tagged);
    const { id: allianceId, tag: oldTag } = await found(leader, { tag: nextTag() });
    await member.post("/request", { allianceId });
    now = addSeconds(now, 1);
    await leader.post("/approve", { baseId: member.id });
    const base = (player: Player, path = "") =>
        tagged.inject({ url: `/bases/${player.id}${path}`, headers: player.headers });
    const supply = async (player: Player) => (await base(player)).json().resources.supply.amount;
    const tagReports = async (player: Player) =>
        (await base(player, "/reports"))
            .json<{ reports: Array<{ type: string }> }>()
            .reports.filter((report) => report.type === "alliance.tagChanged");
    const retagScore = async (player: Player) =>
        (await base(player, "/quests")).json().quests[0].steps[0].points;

    const newTag = nextTag();
    const both = await leader.editIdentity({ name: allianceName("Both"), tag: newTag });
    expect(both.statusCode).toBe(200);
    expect(await supply(leader)).toBe(20 - CHANGE_COST);
    expect(await supply(member)).toBe(20);
    expect(await retagScore(leader)).toBe(1);
    for (const player of [leader, member]) {
        expect(await tagReports(player)).toEqual([
            {
                id: expect.any(String),
                type: "alliance.tagChanged",
                at: now.toISOString(),
                read: false,
                payload: { allianceId, oldTag, newTag, byBaseId: leader.id },
            },
        ]);
    }

    // Unchanged values are free and need no wait; a real change waits out the cooldown.
    expect((await leader.editIdentity({ tag: newTag })).statusCode).toBe(200);
    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS - 1);
    const early = await leader.editIdentity({ name: allianceName("Early") });
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toBe("IDENTITY_COOLDOWN");
    now = addSeconds(now, 1);
    expect((await leader.editIdentity({ name: allianceName("Later") })).statusCode).toBe(200);
    expect(await supply(leader)).toBe(20 - 2 * CHANGE_COST);
    expect(await tagReports(member)).toHaveLength(1);
    expect(await retagScore(leader)).toBe(1);

    // A base that can't pay changes nothing.
    let lastTag = newTag;
    for (const spent of [3, 4]) {
        now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
        lastTag = nextTag();
        expect((await leader.editIdentity({ tag: lastTag })).statusCode).toBe(200);
        expect(await supply(leader)).toBe(20 - spent * CHANGE_COST);
    }
    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
    const broke = await leader.editIdentity({ tag: nextTag() });
    expect(broke.json().error).toBe("INSUFFICIENT_RESOURCES");
    expect((await leader.get()).json().alliance.tag).toBe(lastTag);
    expect(await tagReports(member)).toHaveLength(3);
    expect(await retagScore(leader)).toBe(3);
});

it("tells 100 members of a tag change without locking, settling or saving their bases", async () => {
    const leader = await foundPlayer(tagged);
    const { id: allianceId } = await found(leader, { tag: nextTag() });
    const { accounts, allianceMemberships, bases, reports } = schema;
    const template = (await database.db.select().from(bases)).find(({ id }) => id === leader.id)!;
    const members = Array.from({ length: 99 }, (_, index) => ({
        ...template,
        id: crypto.randomUUID(),
        accountId: crypto.randomUUID(),
        name: `member-${crypto.randomUUID()}`,
        x: 10_000 + index,
        y: 10_000,
    }));
    await database.db
        .insert(accounts)
        .values(members.map(({ accountId, name }) => ({ id: accountId, name, createdAt: now })));
    await database.db.insert(bases).values(members);
    await database.db
        .insert(allianceMemberships)
        .values(members.map(({ id }) => ({ baseId: id, allianceId, joinedAt: now })));
    const memberIds = members.map(({ id }) => id);
    // xmin is the transaction that last wrote a row, whatever it changed.
    const savedBases = async () =>
        (
            await database.db.execute<{ id: string }>("select id, xmin from bases order by id")
        ).rows.filter(({ id }) => memberIds.includes(id));
    const before = await savedBases();
    now = addSeconds(now, 1);

    // Another transaction holds every member's base until the change has gone through.
    await new PgUnitOfWork(database.db).run(async (repositories) => {
        await repositories.bases.lockByIds(memberIds);
        expect((await leader.editIdentity({ tag: nextTag() })).statusCode).toBe(200);
    });

    expect(before).toHaveLength(memberIds.length);
    expect(await savedBases()).toEqual(before);
    const told = (await database.db.select().from(reports)).filter(({ baseId }) =>
        [leader.id, ...memberIds].includes(baseId)
    );
    expect(told.map(({ baseId }) => baseId).toSorted()).toEqual(
        [leader.id, ...memberIds].toSorted()
    );
});

it("shows the live alliance tag wherever a public profile appears", async () => {
    const leader = await foundPlayer(tagged);
    const member = await foundPlayer(tagged);
    const viewer = await foundPlayer(tagged);
    const tag = nextTag();
    const { id: allianceId } = await found(leader, { tag });
    await member.post("/request", { allianceId });
    now = addSeconds(now, 1);
    await leader.post("/approve", { baseId: member.id });
    const profile = async (player: Player) =>
        (
            await tagged.inject({ url: `/bases/${player.id}/profile`, headers: viewer.headers })
        ).json();
    const marker = async (player: Player) =>
        (await tagged.inject({ url: "/map", headers: viewer.headers }))
            .json<{ bases: Array<{ id: string; profile: object }> }>()
            .bases.find((base) => base.id === player.id)?.profile;
    const roster = async () =>
        (await tagged.inject({ url: `/alliances/${allianceId}`, headers: viewer.headers }))
            .json<{ members: Array<{ profile: object }> }>()
            .members.map((entry) => entry.profile);

    expect(await profile(member)).toMatchObject({ baseId: member.id, allianceTag: tag });
    expect(await profile(viewer)).toMatchObject({ allianceTag: null });
    expect(await marker(member)).toEqual(await profile(member));
    expect(await roster()).toEqual([await profile(leader), await profile(member)]);
    expect((await member.get()).json().alliance.members[1].profile).toEqual(await profile(member));

    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
    const retagged = (await leader.editIdentity({ tag: "live" })).json();
    expect(retagged.members.map((entry: { profile: object }) => entry.profile)).toMatchObject([
        { allianceTag: "live" },
        { allianceTag: "live" },
    ]);
    expect(await marker(member)).toMatchObject({ allianceTag: "live" });
    const patched = await tagged.inject({
        method: "PATCH",
        url: `/bases/${member.id}/profile`,
        headers: member.headers,
        payload: { avatar: "basic" },
    });
    expect(patched.json()).toEqual(await profile(member));

    expect((await member.post("/leave")).statusCode).toBe(200);
    expect(await profile(member)).toMatchObject({ allianceTag: null });
    expect(await marker(member)).toMatchObject({ allianceTag: null });

    // Without tags in the pack, an alliance member's profile carries a null tag.
    const untagged = await foundPlayer();
    await found(untagged);
    expect(
        (await app.inject({ url: `/bases/${untagged.id}/profile`, headers: viewer.headers })).json()
    ).toMatchObject({ allianceTag: null });
});

it("keeps every replaced tag, so the tag at any past moment of a stint can be read", async () => {
    const leader = await foundPlayer(tagged);
    const loner = await foundPlayer(tagged);
    const [first, second] = [nextTag(), nextTag()];
    await found(leader, { tag: first });
    const founded = now;
    const at = (seconds: number) => addSeconds(founded, seconds);
    now = at(10);
    await leader.editIdentity({ tag: second });
    now = at(10 + CHANGE_COOLDOWN_SECONDS);
    await leader.editIdentity({ name: allianceName("Renamed") });
    now = at(20 + CHANGE_COOLDOWN_SECONDS);
    expect((await leader.post("/disband")).statusCode).toBe(200);

    const moments = [0, 1, 10, 11, 20 + CHANGE_COOLDOWN_SECONDS, 21 + CHANGE_COOLDOWN_SECONDS];
    const tags = await new PgUnitOfWork(database.db).run(({ alliances }) =>
        alliances.tagsAt([
            ...moments.map((seconds) => ({ baseId: leader.id, at: at(seconds) })),
            { baseId: loner.id, at: at(1) },
        ])
    );
    // A stint covers (joinedAt, leftAt]; a change at a moment still shows the earlier tag then.
    expect(tags.map(({ tag }) => tag)).toEqual([null, first, first, second, second, null, null]);
    expect(tags[1]).toEqual({ baseId: leader.id, at: at(1), tag: first });
});

it("snapshots each base's alliance tag at the report's time, even when its inbox settles late", async () => {
    const sender = await foundPlayer(tagged);
    const target = await foundPlayer(tagged);
    const loner = await foundPlayer(tagged);
    const [senderTag, targetTag, targetRetag, senderRetag] = [1, 2, 3, 4].map(nextTag);
    await found(sender, { tag: senderTag });
    await found(target, { tag: targetTag });
    const base = (player: Player, path: string, method: "GET" | "POST" = "GET", payload?: object) =>
        tagged.inject({
            method,
            url: `/bases/${player.id}${path}`,
            headers: player.headers,
            payload,
        });
    const scoutProfiles = async (player: Player) =>
        (await base(player, "/reports"))
            .json<{ reports: Array<{ type: string; payload: { profiles: object } }> }>()
            .reports.filter(
                (report) => report.type.startsWith("scout") || report.type === "base.scouted"
            )
            .map((report) => report.payload.profiles);
    for (const scout of [sender, loner]) {
        expect((await base(scout, "/role", "POST", { roleId: "scout" })).statusCode).toBe(200);
    }
    expect((await base(sender, "/scouts", "POST", { baseId: target.id })).statusCode).toBe(201);
    expect((await base(loner, "/scouts", "POST", { baseId: target.id })).statusCode).toBe(201);
    const { arrivesAt } = (await base(sender, "/scouts")).json().scouts[0];
    const lonerArrivesAt = (await base(loner, "/scouts")).json().scouts[0].arrivesAt;

    // Before arrival the target's tag changes; at arrival exactly, the sender's does too, and
    // the prior tag wins the tie.
    now = addSeconds(now, 1);
    expect((await target.editIdentity({ tag: targetRetag })).statusCode).toBe(200);
    now = new Date(arrivesAt);
    expect((await sender.editIdentity({ tag: senderRetag })).statusCode).toBe(200);
    // Later still the sender's alliance disbands, before the target's inbox settles.
    now = addSeconds(now, CHANGE_COOLDOWN_SECONDS);
    expect((await sender.post("/disband")).statusCode).toBe(200);
    now = new Date(Math.max(now.getTime(), Date.parse(lonerArrivesAt)));

    const identity = async (player: Player) => {
        const { name, avatar } = (await base(player, "/profile")).json();
        return { name, avatar };
    };
    expect(await scoutProfiles(sender)).toEqual([
        { [target.id]: { ...(await identity(target)), allianceTag: targetRetag } },
    ]);
    expect(await scoutProfiles(target)).toEqual(
        expect.arrayContaining([
            { [sender.id]: { ...(await identity(sender)), allianceTag: senderTag } },
            { [loner.id]: { ...(await identity(loner)), allianceTag: null } },
        ])
    );
});
