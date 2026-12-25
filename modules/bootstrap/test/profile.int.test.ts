import { rm } from "node:fs/promises";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type AllianceView,
    type Services,
} from "@4x-engine/application";
import {
    addSeconds,
    updateBaseProfile,
    type ContentPack,
    type ProfileChanges,
} from "@4x-engine/core";
import { connect, openFirstWorld, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;
let pack: ContentPack;
let services: Services;
let app: FastifyInstance;

beforeAll(async () => {
    const files = {
        resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
        buildings: [],
        base: { scoutSpeed: 3600 },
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
                            count: { on: "base.renamed", points: 1 },
                            target: 2,
                            reward: { resources: { supply: 1 } },
                        },
                    ],
                },
            ],
        },
    };
    const directory = await createPack(files);
    try {
        pack = loadContentPack(directory);
    } finally {
        await rm(directory, { force: true, recursive: true });
    }

    postgres = await startPostgres();
    database = connect(await postgres.createDatabase());
    await runMigrations(database.db);
    await openFirstWorld(database.db, new Date());
    transactions = new PgUnitOfWork(database.db);
    services = createServices({
        pack,
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: transactions,
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });
    app = withActionKeys(buildApi(services, { ...TEST_API, adminToken: "admin" }));
}, 120_000);

afterAll(async () => {
    await app?.close();
    await database?.close();
    await postgres?.stop();
});

/**
 * A new account and its base. Founding names it `Base-<id prefix>`; a `name`, trimmed, is then
 * written in its place as a setup, without a rename's rules or what a rename costs.
 */
async function foundPlayer(name?: string) {
    const { accountId, headers } = await createAccount(app);
    const base = await app.inject({ method: "POST", url: "/bases", headers });
    expect(base.statusCode).toBe(201);
    const { id } = base.json<{ id: string }>();
    if (name !== undefined) {
        await transactions.run(async ({ bases }) => {
            const founded = (await bases.findByIdForUpdate(id))!;
            await bases.update({ ...founded, profile: { ...founded.profile, name: name.trim() } });
        });
    }
    return { id, accountId, headers, url: `/bases/${id}` };
}

type Player = Awaited<ReturnType<typeof foundPlayer>>;
const get = (player: Player, path = "/profile") =>
    app.inject({ url: `${player.url}${path}`, headers: player.headers });
const patch = (player: Player, payload: ProfileChanges) =>
    app.inject({ method: "PATCH", url: `${player.url}/profile`, headers: player.headers, payload });
const post = (player: Player, path: string, payload?: object) =>
    app.inject({ method: "POST", url: `${player.url}${path}`, headers: player.headers, payload });
/** Opens the next world: from now on, bases are founded there. */
const openWorld = async () =>
    expect(
        (
            await app.inject({
                method: "POST",
                url: "/admin/worlds",
                headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            })
        ).statusCode
    ).toBe(201);

async function allowRename(player: Player) {
    expect((await post(player, "/role", { roleId: "writer" })).statusCode).toBe(200);
}

it("shows only the public profile to other signed-in players and keeps changes owner-only", async () => {
    const owner = await foundPlayer("  North  ");
    const viewer = await foundPlayer();

    expect((await app.inject({ url: `${owner.url}/profile` })).statusCode).toBe(401);
    const visitor = { ...owner, headers: viewer.headers };
    expect((await get(visitor)).json()).toEqual({
        baseId: owner.id,
        name: "North",
        avatar: "basic",
        frame: null,
        motto: null,
        allianceTag: null,
        power: 0,
        shielded: false,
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

it("shows the current public profile on the base's map marker", async () => {
    const owner = await foundPlayer("Map Base");
    const viewer = await foundPlayer("Map Viewer");
    const { position, mapWorldId } = (await get(owner, "")).json();
    const marker = async () => {
        const response = await app.inject({
            url: `/map?worldId=${mapWorldId}`,
            headers: viewer.headers,
        });
        expect(response.statusCode).toBe(200);
        return response.json().bases.find((base: { id: string }) => base.id === owner.id);
    };

    expect(await marker()).toEqual({
        id: owner.id,
        homeWorldId: mapWorldId,
        ...position,
        profile: {
            baseId: owner.id,
            name: "Map Base",
            avatar: "basic",
            frame: null,
            motto: null,
            allianceTag: null,
            power: 0,
        },
        shielded: false,
    });
    await allowRename(owner);
    expect(
        (await patch(owner, { name: "Map Renamed", avatar: "second", motto: "Explore" })).statusCode
    ).toBe(200);
    expect((await marker()).profile).toEqual({
        baseId: owner.id,
        name: "Map Renamed",
        avatar: "second",
        frame: null,
        motto: "Explore",
        allianceTag: null,
        power: 0,
    });
});

it("embeds live profiles in alliance rosters without changing membership order", async () => {
    const leader = await foundPlayer("Roster Lead");
    const member = await foundPlayer("Roster Member");
    const viewer = await foundPlayer("Roster Viewer");
    const created = await post(leader, "/alliance", { name: `Roster-${leader.id}` });
    expect(created.statusCode).toBe(201);
    const { id: allianceId } = created.json();
    // A roster shows what the profile endpoint does, but for who is shielded.
    const { shielded, ...leaderProfile } = (await get(leader)).json();
    expect(shielded).toBe(false);
    expect(created.json().members[0].profile).toEqual(leaderProfile);
    expect((await post(member, "/alliance/request", { allianceId })).statusCode).toBe(200);
    now = addSeconds(now, 1);
    const approved = await post(leader, "/alliance/approve", { baseId: member.id });
    expect(approved.statusCode).toBe(200);
    const { shielded: _, ...memberProfile } = (await get(member)).json();
    expect(approved.json().members[1].profile).toEqual(memberProfile);

    await allowRename(member);
    const updated = await patch(member, { name: "Roster Renamed", avatar: "second" });
    expect(updated.statusCode).toBe(200);
    const roster = await app.inject({ url: `/alliances/${allianceId}`, headers: viewer.headers });
    expect(roster.statusCode).toBe(200);
    expect(roster.json().members).toEqual([
        {
            baseId: leader.id,
            joinedAt: created.json().createdAt,
            rankId: null,
            titleId: null,
            profile: leaderProfile,
        },
        {
            baseId: member.id,
            joinedAt: now.toISOString(),
            rankId: null,
            titleId: null,
            profile: updated.json(),
        },
    ]);
    // Only its members see what each of them may still receive.
    const { members, ...alliance } = roster.json<AllianceView>();
    const forMembers = members.map((listed) => ({ ...listed, intakeLeft: null }));
    expect((await get(member, "/alliance")).json().alliance).toEqual({
        ...alliance,
        members: forMembers,
    });
    expect((await post(leader, "/alliance/kick", { baseId: member.id })).json().members).toEqual(
        forMembers.slice(0, 1)
    );
});

it("snapshots scout identities at arrival even when the other inbox settles after a rename", async () => {
    const sender = await foundPlayer("Scout Sender");
    const target = await foundPlayer("Scout Target");
    await allowRename(sender);
    await allowRename(target);
    expect((await post(sender, "/scouts", { baseId: target.id })).statusCode).toBe(201);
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
        { type: "base.profile.reset" },
        {
            id: scout.id,
            type: "base.scouted",
            payload: { profiles: { [sender.id]: { name: "Scout Sender", avatar: "basic" } } },
        },
    ]);
});

it("keeps names unique per world: another world may reuse one, a rename in the same may not", async () => {
    const left = await foundPlayer("Pioneer");
    await openWorld();
    const right = await foundPlayer("pIoNeEr");
    expect((await get(right)).json().name).toBe("pIoNeEr");
    const neighbour = await foundPlayer();

    await allowRename(neighbour);
    const clash = await patch(neighbour, { name: "pioneer" });
    expect(clash.json().error).toBe("NAME_TAKEN");
    await allowRename(right);
    expect((await patch(right, { name: "Explorer" })).statusCode).toBe(200);
    now = addSeconds(now, 1);
    expect((await patch(neighbour, { name: "pioneer" })).statusCode).toBe(200);
    expect((await get(left)).json().name).toBe("Pioneer");
});

it("founds with the fallback name, as the account has none", async () => {
    const owner = await foundPlayer();

    expect((await get(owner)).json().name).toBe(`Base-${owner.id.slice(0, 8)}`);
    await expect(
        transactions.run(({ accounts }) => accounts.findById(owner.accountId))
    ).resolves.toEqual({
        id: owner.accountId,
        createdAt: now,
        refundCount: 0,
        deletion: null,
        deletedAt: null,
    });
});

it("persists store unlocks, consumes only one concurrent token, and scores the rename", async () => {
    const owner = await foundPlayer("Collector");
    expect((await post(owner, "/store/cosmetics/purchase")).statusCode).toBe(200);
    const useBadge = () => post(owner, "/items/badge-token/use");
    const responses = await behindBaseLock(database.db, owner.id, () => [useBadge(), useBadge()]);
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
        await transactions.run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(winner.id))!;
            await bases.update(updateBaseProfile(pack, base, { name: "Élan" }, now));
            pending = patch(loser, { name: " éLAN ", motto: "also rolled back" });
            await expect
                .poll(async () => {
                    const { rows } = await database.db.execute<{ count: number }>(`
                    SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE 'update "bases" set %'
                `);
                    return rows[0].count;
                }, WAIT)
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
    const replacement = `Base-${owner.id.slice(0, 8)}`;
    await foundPlayer(replacement);

    await services.profiles.resetProfile(owner.id);

    expect((await get(owner)).json()).toMatchObject({ name: `${replacement} 2`, motto: null });
    expect((await get(owner, "")).json().resources.supply.amount).toBe(17);
    expect((await get(owner, "/quests")).json().quests[0].steps[0].points).toBe(1);
    expect((await patch(owner, { name: "Third Name" })).json().error).toBe("RENAME_COOLDOWN");
    expect((await get(owner, "/reports")).json().reports).toMatchObject([
        { type: "base.profile.reset", read: false },
    ]);
    expect(
        (
            await app.inject({
                method: "POST",
                url: `/admin${owner.url}/profile/reset`,
                headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            })
        ).statusCode
    ).toBe(404);
});
