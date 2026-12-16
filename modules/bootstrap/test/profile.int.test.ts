import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildApi, DevAuthenticator } from "@4x-engine/api";
import { createServices, type Services } from "@4x-engine/application";
import {
    addSeconds,
    updateColonyProfile,
    type ContentPack,
    type ProfileChanges,
} from "@4x-engine/core";
import { connect, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { loadContentPack } from "../src/app.js";
import { behindColonyLock } from "./postgres-locks.js";

let now = new Date("2026-01-01T00:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let pack: ContentPack;
let services: Services;
let app: FastifyInstance;

beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "4x-profiles-"));
    try {
        const files = {
            resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
            buildings: [],
            colony: { scoutSpeed: 3600 },
            roles: [{ id: "writer", grants: { rename: 1, scouts: 1 } }],
            profile: {
                avatars: [
                    { id: "basic", default: true },
                    { id: "second", default: true },
                    { id: "badge" },
                ],
                frames: [{ id: "border" }],
                mottoMaxLength: 24,
                bannedNamePatterns: ["forbidden"],
                renameCost: { resources: { supply: 3 } },
                renameCooldownSeconds: 60,
            },
            items: [
                { id: "badge-token", effect: { type: "unlock", avatar: "badge" } },
                { id: "frame-token", effect: { type: "unlock", frame: "border" } },
            ],
            store: [
                {
                    id: "cosmetics",
                    currency: "supply",
                    price: 1,
                    reward: { items: { "badge-token": 2, "frame-token": 1 } },
                },
            ],
            quests: {
                quests: [
                    {
                        id: "rename",
                        reset: "none",
                        steps: [
                            {
                                count: { on: "colony.renamed", points: 1 },
                                target: 2,
                                reward: { resources: { supply: 1 } },
                            },
                        ],
                    },
                ],
            },
        };
        await Promise.all(
            Object.entries(files).map(([file, contents]) =>
                writeFile(join(directory, `${file}.json`), JSON.stringify(contents))
            )
        );
        pack = loadContentPack(directory);
    } finally {
        await rm(directory, { force: true, recursive: true });
    }

    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    database = connect(container.getConnectionUri());
    await runMigrations(database.db);
    transactions = new PgUnitOfWork(database.db);
    services = createServices({
        pack,
        clock: { now: () => now },
        unitOfWork: transactions,
        authenticator: new DevAuthenticator("test"),
    });
    app = buildApi(services, { adminToken: "admin" });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await database?.close();
    await container?.stop();
});

async function foundPlayer(name: string) {
    const account = await app.inject({ method: "POST", url: "/accounts", payload: { name } });
    expect(account.statusCode).toBe(201);
    const accountId = account.json<{ accountId: string }>().accountId;
    const headers = { authorization: `Bearer ${account.json<{ token: string }>().token}` };
    const colony = await app.inject({ method: "POST", url: "/colonies", headers });
    expect(colony.statusCode).toBe(201);
    const { id } = colony.json<{ id: string }>();
    return { id, accountId, headers, url: `/colonies/${id}` };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;
const get = (player: Player, path = "/profile") =>
    app.inject({ url: `${player.url}${path}`, headers: player.headers });
const patch = (player: Player, payload: ProfileChanges) =>
    app.inject({ method: "PATCH", url: `${player.url}/profile`, headers: player.headers, payload });
const post = (player: Player, path: string, payload?: object) =>
    app.inject({ method: "POST", url: `${player.url}${path}`, headers: player.headers, payload });
const group = (player: Player, groupId: string | null) =>
    app.inject({
        method: "PUT",
        url: `/admin${player.url}/group`,
        headers: { authorization: "Bearer admin" },
        payload: { groupId },
    });

async function allowRename(player: Player) {
    expect((await post(player, "/role", { roleId: "writer" })).statusCode).toBe(200);
}

it("shows only the public profile to other signed-in players and keeps changes owner-only", async () => {
    const owner = await foundPlayer("  North  ");
    const viewer = await foundPlayer("nOrTh");

    expect((await get(viewer)).json().name).toBe("nOrTh#2");
    expect((await app.inject({ url: `${owner.url}/profile` })).statusCode).toBe(401);
    const visitor = { ...owner, headers: viewer.headers };
    expect((await get(visitor)).json()).toEqual({
        colonyId: owner.id,
        name: "North",
        avatar: "basic",
        frame: null,
        motto: null,
        allianceTag: null,
    });
    expect((await get(visitor, "/profile/unlocks")).statusCode).toBe(404);
    expect((await patch(visitor, { motto: "No" })).statusCode).toBe(404);
    expect((await patch(owner, { name: "Southern" })).statusCode).toBe(403);
    expect((await get(owner, "/profile/unlocks")).json()).toEqual({
        avatars: ["basic", "second"],
        frames: [],
    });
    expect((await patch(owner, { avatar: "second", motto: "Hello!" })).json()).toMatchObject({
        avatar: "second",
        motto: "Hello!",
    });
    expect((await patch(owner, { motto: "ForBidDen" })).json().error).toBe("NAME_NOT_ALLOWED");
    expect((await patch(owner, { motto: null })).json().motto).toBeNull();
});

it("shows the current public profile on the colony's map marker", async () => {
    const owner = await foundPlayer("Map Colony");
    const viewer = await foundPlayer("Map Viewer");
    const { position } = (await get(owner, "")).json();
    const marker = async () => {
        const response = await app.inject({ url: "/map", headers: viewer.headers });
        expect(response.statusCode).toBe(200);
        return response.json().colonies.find((colony: { id: string }) => colony.id === owner.id);
    };

    expect(await marker()).toEqual({
        id: owner.id,
        ...position,
        profile: {
            colonyId: owner.id,
            name: "Map Colony",
            avatar: "basic",
            frame: null,
            motto: null,
            allianceTag: null,
        },
    });
    await allowRename(owner);
    expect(
        (await patch(owner, { name: "Map Renamed", avatar: "second", motto: "Explore" })).statusCode
    ).toBe(200);
    expect((await marker()).profile).toEqual({
        colonyId: owner.id,
        name: "Map Renamed",
        avatar: "second",
        frame: null,
        motto: "Explore",
        allianceTag: null,
    });
});

it("embeds live profiles in alliance rosters without changing membership order", async () => {
    const leader = await foundPlayer("Roster Lead");
    const member = await foundPlayer("Roster Member");
    const viewer = await foundPlayer("Roster Viewer");
    const created = await post(leader, "/alliance", { name: `Roster-${leader.id}` });
    expect(created.statusCode).toBe(201);
    const { id: allianceId } = created.json();
    const leaderProfile = (await get(leader)).json();
    expect(created.json().members[0].profile).toEqual(leaderProfile);
    expect((await post(member, "/alliance/request", { allianceId })).statusCode).toBe(200);
    now = addSeconds(now, 1);
    const approved = await post(leader, "/alliance/approve", { colonyId: member.id });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().members[1].profile).toEqual((await get(member)).json());

    await allowRename(member);
    const updated = await patch(member, { name: "Roster Renamed", avatar: "second" });
    expect(updated.statusCode).toBe(200);
    const roster = await app.inject({ url: `/alliances/${allianceId}`, headers: viewer.headers });
    expect(roster.statusCode).toBe(200);
    expect(roster.json().members).toEqual([
        {
            colonyId: leader.id,
            joinedAt: created.json().createdAt,
            rankId: null,
            titleId: null,
            profile: leaderProfile,
        },
        {
            colonyId: member.id,
            joinedAt: now.toISOString(),
            rankId: null,
            titleId: null,
            profile: updated.json(),
        },
    ]);
    expect((await get(member, "/alliance")).json().alliance).toEqual(roster.json());
    expect((await post(leader, "/alliance/kick", { colonyId: member.id })).json().members).toEqual(
        roster.json().members.slice(0, 1)
    );
});

it("snapshots scout identities at arrival even when the other inbox settles after a rename", async () => {
    const sender = await foundPlayer("Scout Sender");
    const target = await foundPlayer("Scout Target");
    await allowRename(sender);
    await allowRename(target);
    expect((await post(sender, "/scouts", { colonyId: target.id })).statusCode).toBe(201);
    const {
        scouts: [scout],
    } = (await get(sender, "/scouts")).json();
    expect((await patch(target, { name: "Before Arrival", avatar: "second" })).statusCode).toBe(
        200
    );

    now = new Date(scout.arrivesAt);
    const senderInbox = await get(sender, "/reports");
    expect(senderInbox.json().reports).toMatchObject([
        {
            id: scout.id,
            type: "scout.report",
            payload: { profiles: { [target.id]: { name: "Before Arrival", avatar: "second" } } },
        },
    ]);

    now = addSeconds(now, 1);
    expect((await patch(sender, { name: "After Sending", avatar: "second" })).statusCode).toBe(200);
    expect((await services.profiles.resetProfile(target.id)).name).not.toBe("Before Arrival");
    expect((await get(sender, "/reports")).json()).toEqual(senderInbox.json());
    expect((await get(target, "/reports")).json().reports).toMatchObject([
        { type: "colony.profile.reset" },
        {
            id: scout.id,
            type: "colony.scouted",
            payload: { profiles: { [sender.id]: { name: "Scout Sender", avatar: "basic" } } },
        },
    ]);
});

it("applies the unique name rule on group moves and frees old names immediately", async () => {
    const left = await foundPlayer("Pioneer");
    expect((await group(left, "red")).statusCode).toBe(200);
    const right = await foundPlayer("pIoNeEr");
    expect((await get(right)).json().name).toBe("pIoNeEr");
    expect((await group(right, "blue")).statusCode).toBe(200);
    expect((await group(right, "red")).json().error).toBe("NAME_TAKEN");
    await allowRename(left);
    expect((await patch(left, { name: "Explorer" })).statusCode).toBe(200);
    now = addSeconds(now, 1);
    expect((await group(right, "red")).statusCode).toBe(200);
});

it("does not publish a banned login label when founding a colony", async () => {
    const owner = await foundPlayer("forbidden label");
    expect((await get(owner)).json().name).toBe(`Colony-${owner.id.slice(0, 8)}`);
    await expect(
        transactions.run(({ accounts }) => accounts.findById(owner.accountId))
    ).resolves.toMatchObject({ name: "forbidden label" });
});

it("persists store unlocks, consumes only one concurrent token, and scores the rename", async () => {
    const owner = await foundPlayer("Collector");
    expect((await post(owner, "/store/cosmetics/purchase")).statusCode).toBe(200);
    const useBadge = () => post(owner, "/items/badge-token/use");
    const responses = await behindColonyLock(database.db, owner.id, () => [useBadge(), useBadge()]);
    expect(
        responses.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
    ).toEqual([200, 409]);
    expect(responses.find(({ statusCode }) => statusCode === 409)?.json().error).toBe(
        "ALREADY_UNLOCKED"
    );
    expect((await get(owner, "")).json().items["badge-token"]).toBe(1);
    expect((await post(owner, "/items/frame-token/use")).statusCode).toBe(200);
    expect((await get(owner, "/profile/unlocks")).json()).toEqual({
        avatars: ["basic", "second", "badge"],
        frames: ["border"],
    });
    expect((await patch(owner, { avatar: "badge", frame: "border" })).statusCode).toBe(200);

    await allowRename(owner);
    expect((await patch(owner, { name: " Collector Two " })).json()).toMatchObject({
        name: "Collector Two",
        avatar: "badge",
        frame: "border",
    });
    expect((await patch(owner, { name: "Collector Three" })).json().error).toBe("RENAME_COOLDOWN");
    expect((await get(owner, "")).json().resources.supply.amount).toBe(16);
    expect((await get(owner, "/quests")).json().quests[0].steps[0].points).toBe(1);
});

it("rolls back the losing rename while the competing index entry is uncommitted", async () => {
    const winner = await foundPlayer("Winner");
    const loser = await foundPlayer("Loser");
    await allowRename(winner);
    await allowRename(loser);

    let pending: ReturnType<typeof patch> | undefined;
    try {
        await transactions.run(async ({ colonies }) => {
            const colony = (await colonies.findByIdForUpdate(winner.id))!;
            await colonies.update(updateColonyProfile(pack, colony, { name: "Élan" }, now));
            pending = patch(loser, { name: " éLAN ", motto: "also rolled back" });
            await expect
                .poll(async () => {
                    const { rows } = await database.db.execute<{ count: number }>(`
                    SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE 'update "colonies" set %'
                `);
                    return rows[0].count;
                })
                .toBe(1);
        });
    } finally {
        await pending;
    }

    const rejected = await pending!;
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toBe("NAME_TAKEN");
    expect((await get(loser)).json()).toMatchObject({ name: "Loser", motto: null });
    expect((await get(loser, "")).json().resources.supply.amount).toBe(20);
    expect((await get(loser, "/quests")).json().quests[0].steps[0].points).toBe(0);
    expect((await patch(loser, { name: "Another Name" })).statusCode).toBe(200);
});

it("resets by service only, reports the reset, and keeps an active rename cooldown", async () => {
    const owner = await foundPlayer("Moderated");
    await allowRename(owner);
    expect((await patch(owner, { name: "Renamed", motto: "Hello" })).statusCode).toBe(200);
    const replacement = `Colony-${owner.id.slice(0, 8)}`;
    await foundPlayer(replacement);

    await services.profiles.resetProfile(owner.id);

    expect((await get(owner)).json()).toMatchObject({ name: `${replacement}#2`, motto: null });
    expect((await get(owner, "")).json().resources.supply.amount).toBe(17);
    expect((await get(owner, "/quests")).json().quests[0].steps[0].points).toBe(1);
    expect((await patch(owner, { name: "Third Name" })).json().error).toBe("RENAME_COOLDOWN");
    expect((await get(owner, "/reports")).json().reports).toMatchObject([
        { type: "colony.profile.reset", read: false },
    ]);
    expect(
        (
            await app.inject({
                method: "POST",
                url: `/admin${owner.url}/profile/reset`,
                headers: { authorization: "Bearer admin" },
            })
        ).statusCode
    ).toBe(404);
});
