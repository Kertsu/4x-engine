import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DomainEventBus } from "@4x-engine/application";
import {
    addSeconds,
    FACT_KINDS,
    foundBase,
    type Base,
    type NewAnalyticsEvent,
} from "@4x-engine/core";
import {
    ANALYTICS_OFF,
    connect,
    PgAnalyticsRepository,
    type Connection,
} from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { copyFixturePack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Text no id, number or date the engine writes can contain: its capitals aren't hex. */
const MARKER = "Qz9";
const PACK_VERSION = `analytics-${randomUUID()}`;

let now = new Date("2026-03-02T00:00:00Z");
let container: StartedPostgreSqlContainer | undefined;
let databaseUrl: string;
let packDir: string;
let app: FastifyInstance;
let database: Connection;
const apps: Array<FastifyInstance> = [];

/** One window per fact kind, each scoring 1 point per fact, so its points count the facts. */
const countingTemplateOf = (kind: string) => `count-${kind.replaceAll(".", "-").toLowerCase()}`;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    databaseUrl = container.getConnectionUri();
    packDir = await copyFixturePack();
    await writeFile(
        join(packDir, "pack.json"),
        JSON.stringify({ id: "fixture", version: PACK_VERSION })
    );
    const basePath = join(packDir, "base.json");
    const settings = JSON.parse(await readFile(basePath, "utf8"));
    await writeFile(
        basePath,
        JSON.stringify({ ...settings, allianceTag: { minLength: 2, maxLength: 4 } })
    );
    await writeFile(
        join(packDir, "profile.json"),
        JSON.stringify({ avatars: [{ id: "basic", default: true }], mottoMaxLength: 40 })
    );
    const rolePath = join(packDir, "roles.json");
    const roles = JSON.parse(await readFile(rolePath, "utf8"));
    await writeFile(rolePath, JSON.stringify([...roles, { id: "writer", grants: { rename: 1 } }]));
    await writeFile(join(packDir, "chat.json"), JSON.stringify({ world: {}, alliance: {} }));
    await writeFile(
        join(packDir, "products.json"),
        JSON.stringify([{ id: "starter.pack", reward: { resources: { alpha: 100 } } }])
    );
    const eventPath = join(packDir, "events.json");
    const events = JSON.parse(await readFile(eventPath, "utf8"));
    await writeFile(
        eventPath,
        JSON.stringify([
            ...events,
            ...Object.keys(FACT_KINDS).map((kind) => ({
                id: countingTemplateOf(kind),
                durationSeconds: 30 * 86_400,
                rules: [{ on: kind, points: 1 }],
            })),
        ])
    );
    app = await server();
    database = connect(databaseUrl);
}, 180_000);

afterAll(async () => {
    await database?.close();
    for (const started of apps) {
        await started.close();
    }
    await container?.stop();
    if (packDir) {
        await rm(packDir, { recursive: true, force: true });
    }
});

async function server(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const started = await createApp({
        databaseUrl,
        contentPackDir: packDir,
        authSecret: "test",
        clock: { now: () => now },
        adminToken: "admin",
        maintenanceToken: "maintenance",
        receiptsFake: true,
        ...config,
    });
    apps.push(started);

    return started;
}

type AnalyticsRow = {
    id: string;
    seq: string;
    kind: string;
    occurred_at: Date;
    recorded_at: Date;
    account_id: string;
    base_id: string | null;
    world_id: string | null;
    alliance_id: string | null;
    pack_version: string;
    play_session_id: string | null;
    attributes: Record<string, unknown>;
};

async function rows(baseOrAccountId: string, kind?: string): Promise<Array<AnalyticsRow>> {
    const { rows: found } = await database.db.execute<AnalyticsRow>(
        `select * from analytics_events
        where (base_id::text = '${baseOrAccountId}' or account_id::text = '${baseOrAccountId}')
        ${kind ? `and kind = '${kind}'` : ""}
        order by seq`
    );
    return found.map((row) => ({
        ...row,
        occurred_at: new Date(row.occurred_at),
        recorded_at: new Date(row.recorded_at),
    }));
}

async function homeWorldOf(baseId: string): Promise<string> {
    const { rows: found } = await database.db.execute<{ home_world_id: string }>(
        `select home_world_id from bases where id = '${baseId}'`
    );
    return found[0].home_world_id;
}

const advance = (seconds: number) => {
    now = addSeconds(now, seconds);
};

async function player(on = app, name = "tester", deviceLabel?: string) {
    const account = await on.inject({
        method: "POST",
        url: "/accounts",
        payload: { name, ...(deviceLabel && { deviceLabel }) },
    });
    expect(account.statusCode).toBe(201);
    const { accountId, accessToken, refreshToken } = account.json<{
        accountId: string;
        accessToken: string;
        refreshToken: string;
    }>();
    const headers = { authorization: `Bearer ${accessToken}` };
    const created = await on.inject({ method: "POST", url: "/bases", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();

    return { accountId, id, headers, url: `/bases/${id}`, tokens: [accessToken, refreshToken] };
}

type Player = Awaited<ReturnType<typeof player>>;

function send(
    owner: Player,
    method: InjectOptions["method"],
    suffix: string,
    payload?: object,
    { on = app, key }: { on?: FastifyInstance; key?: string } = {}
) {
    return on.inject({
        method,
        url: `${owner.url}${suffix}`,
        headers: { ...owner.headers, ...(key && { "idempotency-key": key }) },
        ...(payload && { payload }),
    });
}

/** A saving request that changes nothing but the base's settle. */
const touch = (owner: Player, options?: { on?: FastifyInstance; key?: string }) =>
    send(owner, "PUT", "/formations/0", { army: {}, defends: false }, options);

async function upgradeFinished(owner: Player) {
    const started = await send(owner, "POST", "/builds", { buildingId: "alpha-producer" });
    expect(started.statusCode).toBe(201);
    advance(120);
}

it("writes the lifecycle of an account and a base, with the pack's version", async () => {
    const owner = await player();

    const [created, founded] = await rows(owner.accountId);
    expect(created).toMatchObject({
        kind: "account.created",
        account_id: owner.accountId,
        base_id: null,
        world_id: null,
        alliance_id: null,
        pack_version: PACK_VERSION,
        play_session_id: null,
        attributes: {},
    });
    expect(created.occurred_at).toEqual(now);
    expect(founded).toMatchObject({
        kind: "base.founded",
        account_id: owner.accountId,
        base_id: owner.id,
        alliance_id: null,
        pack_version: PACK_VERSION,
        attributes: {},
    });
    expect(founded.world_id).toBe(await homeWorldOf(owner.id));
    expect(founded.occurred_at).toEqual(now);
    expect(BigInt(founded.seq)).toBeGreaterThan(BigInt(created.seq));
});

it("writes a fact once: reads don't, the saving request does, and its repeat doesn't", async () => {
    const owner = await player();
    await upgradeFinished(owner);

    for (const path of ["", "/store", "/events", "/vip", "/sign-in", "/profile", "/drops"]) {
        expect((await send(owner, "GET", path)).statusCode).toBe(200);
    }
    expect(await rows(owner.id, "building.upgraded")).toEqual([]);

    const key = randomUUID();
    expect((await touch(owner, { key })).statusCode).toBe(200);
    expect((await touch(owner, { key })).statusCode).toBe(200);
    expect((await touch(owner)).statusCode).toBe(200);
    advance(5);
    // A read that saves the base, for the quests it delivers.
    expect((await send(owner, "GET", "/quests")).statusCode).toBe(200);
    expect((await touch(owner)).statusCode).toBe(200);

    const upgraded = await rows(owner.id, "building.upgraded");
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({
        account_id: owner.accountId,
        base_id: owner.id,
        world_id: await homeWorldOf(owner.id),
        alliance_id: null,
        pack_version: PACK_VERSION,
        play_session_id: null,
        attributes: { buildingId: "alpha-producer", level: 2 },
    });
    expect(upgraded[0].occurred_at).toEqual(addSeconds(now, -125 + 60));
    // A UUID v7: its version digit is 7.
    expect(upgraded[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
    expect(upgraded[0].recorded_at.getTime()).not.toBeNaN();
});

it("writes nothing for an action that fails after settling", async () => {
    const owner = await player();
    await upgradeFinished(owner);

    // Settles the base, then refuses: the offer isn't on sale until January 3rd... of 2026.
    const refused = await send(owner, "POST", "/store/weekend-deal/purchase");
    expect(refused.statusCode).toBe(409);
    expect(await rows(owner.id, "building.upgraded")).toEqual([]);

    expect((await touch(owner)).statusCode).toBe(200);
    expect(await rows(owner.id, "building.upgraded")).toHaveLength(1);
});

it("writes nothing for an action that fails after saving the base", async () => {
    const failing = new DomainEventBus(() => {});
    failing.listen("march.dispatched", () => {
        throw new Error("the listener fails");
    });
    const failingServer = await server({ domainEvents: failing });
    const owner = await player();
    expect((await send(owner, "POST", "/builds", { buildingId: "storehouse" })).statusCode).toBe(
        201
    );
    advance(120);
    const trained = await send(owner, "POST", "/training", { unitId: "unit-a", count: 1 });
    expect(trained.statusCode, trained.body).toBe(201);
    advance(31);

    // The listener runs after the save, in the same transaction.
    const refused = await send(
        owner,
        "POST",
        "/marches",
        { spawnId: "spawn-1", army: { "unit-a": 1 } },
        { on: failingServer }
    );
    expect(refused.statusCode).toBe(500);
    expect(await rows(owner.id, "unit.trained")).toEqual([]);

    expect((await touch(owner)).statusCode).toBe(200);
    expect(await rows(owner.id, "unit.trained")).toHaveLength(1);
});

it("writes a fact once when two servers save the base at the same time", async () => {
    const second = await server();
    const owner = await player();
    await upgradeFinished(owner);

    const answers = await behindBaseLock(database.db, owner.id, () => [
        touch(owner),
        touch(owner, { on: second }),
    ]);

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await rows(owner.id, "building.upgraded")).toHaveLength(1);
});

it("records the alliance the base was in when the fact landed, not the one it is in now", async () => {
    const owner = await player();
    const founded = await send(owner, "POST", "/alliance", { name: "Then", tag: "TH" });
    expect(founded.statusCode).toBe(201);
    const { id: allianceId } = founded.json<{ id: string }>();
    advance(1);
    await upgradeFinished(owner);

    const disbanded = await send(owner, "POST", "/alliance/disband");
    expect(disbanded.statusCode, disbanded.body).toBe(200);
    expect((await touch(owner)).statusCode).toBe(200);

    const [upgraded] = await rows(owner.id, "building.upgraded");
    expect(upgraded.alliance_id).toBe(allianceId);
    expect((await send(owner, "GET", "/alliance")).json().alliance).toBeNull();
});

it("never writes text a player entered, a session, a token, or a store's transaction id", async () => {
    // Every text below holds the marker, and the base's name is its author's name in chat.
    const owner = await player(app, `Name ${MARKER}`, `Phone ${MARKER}`);
    const member = await player(app, `Member ${MARKER}`, `Tablet ${MARKER}`);
    const refreshed = await app.inject({
        method: "POST",
        url: "/auth/refresh",
        payload: { refreshToken: owner.tokens[1] },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    const renewed = refreshed.json<{ accessToken: string; refreshToken: string }>();
    owner.headers = { authorization: `Bearer ${renewed.accessToken}` };
    const answers = [
        await send(owner, "POST", "/role", { roleId: "writer" }),
        await send(owner, "PATCH", "/profile", {
            name: `Renamed ${MARKER}`,
            motto: `Motto ${MARKER}`,
        }),
        await send(owner, "POST", "/alliance", { name: `Alliance ${MARKER}`, tag: `${MARKER}A` }),
    ];
    const { id: allianceId } = answers[2].json<{ id: string }>();
    answers.push(
        await send(owner, "PATCH", "/alliance/identity", {
            name: `Other ${MARKER}`,
            tag: `${MARKER}B`,
        }),
        await send(owner, "PUT", "/alliance/description", { description: `About ${MARKER}` }),
        await send(owner, "POST", "/alliance/announcements", { text: `News ${MARKER}` }),
        await send(owner, "POST", "/chat/world/messages", { text: `Hello ${MARKER}` }),
        await send(owner, "POST", "/chat/alliance/messages", { text: `Hi ${MARKER}` }),
        await send(member, "POST", "/alliance/request", { allianceId }),
        await send(owner, "POST", "/receipts", {
            provider: "fake",
            receipt: { transactionId: `order-${MARKER}`, productId: "starter.pack" },
        })
    );
    for (const answer of answers) {
        expect(answer.statusCode, answer.body).toBeLessThan(300);
    }
    expect((await touch(owner)).statusCode).toBe(200);

    const kinds = (await rows(owner.id)).map(({ kind }) => kind);
    expect(kinds).toEqual(
        expect.arrayContaining(["base.renamed", "alliance.tagChanged", "receipt.granted"])
    );
    const { rows: leaked } = await database.db.execute(
        `select kind from analytics_events where to_jsonb(analytics_events)::text like '%${MARKER}%'`
    );
    expect(leaked).toEqual([]);
    const { rows: sessions } = await database.db.execute<{ id: string; hash: string }>(
        `select id::text, refresh_token_hash as hash from sessions
        where account_id in ('${owner.accountId}', '${member.accountId}')`
    );
    const secrets = [
        ...owner.tokens,
        ...member.tokens,
        renewed.accessToken,
        renewed.refreshToken,
        ...sessions.flatMap(({ id, hash }) => [id, hash]),
    ];
    expect(sessions).toHaveLength(2);
    for (const secret of secrets) {
        const { rows: found } = await database.db.execute(
            `select kind from analytics_events
            where strpos(to_jsonb(analytics_events)::text, '${secret.replaceAll("'", "''")}') > 0`
        );
        expect(found, secret).toEqual([]);
    }
    const [renamed] = await rows(owner.id, "base.renamed");
    expect(renamed.attributes).toEqual({});
    const [granted] = await rows(owner.id, "receipt.granted");
    expect(granted.attributes).toEqual({
        provider: "fake",
        productId: "starter.pack",
        amounts: { alpha: 100 },
    });
});

it("writes no kind that is switched off, and nothing at all with analytics off", async () => {
    const off = await server({ analytics: { enabled: false } });
    const quiet = await server({ analytics: { disabledKinds: ["building.upgraded"] } });

    const unseen = await player(off);
    await upgradeFinished(unseen);
    expect((await touch(unseen, { on: off })).statusCode).toBe(200);
    expect(await rows(unseen.accountId)).toEqual([]);

    const owner = await player(quiet);
    await upgradeFinished(owner);
    expect((await touch(owner, { on: quiet })).statusCode).toBe(200);
    expect((await rows(owner.accountId)).map(({ kind }) => kind)).toEqual([
        "account.created",
        "base.founded",
    ]);
});

it("sends no statement for analytics when it is off, or nothing is left to write", async () => {
    const statements = vi.spyOn(database.db, "execute");
    onTestFinished(() => statements.mockRestore());
    const executor = database.db;
    const fact = {
        kind: "unit.trained",
        occurredAt: now,
        allianceId: null,
        worldId: randomUUID(),
        attributes: { unitId: "unit-a", count: 1 },
    };
    const founded = foundBase(
        loadContentPack(packDir),
        { id: randomUUID(), accountId: randomUUID(), homeWorldId: randomUUID() },
        now
    );
    const base: Base = { ...founded, analytics: [fact] };
    const on = { enabled: true, packVersion: PACK_VERSION } as const;

    await new PgAnalyticsRepository(executor, ANALYTICS_OFF).appendFacts(base);
    await new PgAnalyticsRepository(executor, { ...on, disabledKinds: new Set() }).appendFacts({
        ...base,
        analytics: [],
    });
    await new PgAnalyticsRepository(executor, {
        ...on,
        disabledKinds: new Set(["unit.trained"]),
    }).appendFacts(base);
    expect(statements).not.toHaveBeenCalled();

    await new PgAnalyticsRepository(executor, { ...on, disabledKinds: new Set() }).appendFacts(
        base
    );
    expect(statements).toHaveBeenCalledTimes(1);
    expect(await rows(base.id)).toHaveLength(1);
});

it("refuses to boot with a kind it doesn't know switched off", async () => {
    await expect(
        server({ analytics: { disabledKinds: ["building.upgraded", "building.upgradeed"] } })
    ).rejects.toThrow("building.upgradeed");
});

it("writes thousands of events with one statement, in their order", async () => {
    const statements = vi.spyOn(database.db, "execute");
    onTestFinished(() => statements.mockRestore());
    const repository = new PgAnalyticsRepository(database.db, {
        enabled: true,
        packVersion: PACK_VERSION,
        disabledKinds: new Set(["vip.dailyClaimed"]),
    });
    const accountId = randomUUID();
    const count = 20_000;
    const events: Array<NewAnalyticsEvent> = Array.from({ length: count }, (_, index) => ({
        kind: index % 1000 === 999 ? "vip.dailyClaimed" : "unit.trained",
        occurredAt: addSeconds(now, index),
        accountId,
        baseId: null,
        worldId: null,
        allianceId: null,
        attributes: { unitId: "unit-a", count: index },
    }));

    await repository.append(events);
    await repository.append([]);
    await repository.append(events.filter(({ kind }) => kind === "vip.dailyClaimed"));

    expect(statements).toHaveBeenCalledTimes(1);
    const written = await rows(accountId);
    expect(written).toHaveLength(count - count / 1000);
    expect(written.map(({ attributes }) => attributes.count)).toEqual(
        events
            .filter(({ kind }) => kind === "unit.trained")
            .map(({ attributes }) => attributes.count)
    );
});

/** A seeded generator, so a failing run can be repeated with its seed. */
function randomFrom(seed: number) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let value = Math.imul(state ^ (state >>> 15), 1 | state);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
}

it("writes the facts of a base that a background loop settles, once", async () => {
    const owner = await player();
    const created = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin" },
        payload: { templateId: "gather-race", startsAt: addSeconds(now, 1).toISOString() },
    });
    expect(created.statusCode, created.body).toBe(201);
    advance(2);
    expect(
        (await send(owner, "POST", "/builds", { buildingId: "alpha-producer" })).statusCode
    ).toBe(201);
    // The build ends in the window, and nobody loads the base again: the freeze settles it.
    advance(2 * 3600);

    const looping = await server({ eventFreezePollMs: 20 });
    await expect
        .poll(() => rows(owner.id, "building.upgraded"), { timeout: 20_000, interval: 20 })
        .toHaveLength(1);
    await looping.close();

    expect((await touch(owner)).statusCode).toBe(200);
    expect(await rows(owner.id, "building.upgraded")).toHaveLength(1);
});

it("writes every fact that events count, once, over a long random run", async () => {
    const seed = Number(process.env.ANALYTICS_RUN_SEED ?? Date.now() % 1_000_000);
    const random = randomFrom(seed);
    const pick = <Item>(items: ReadonlyArray<Item>): Item =>
        items[Math.floor(random() * items.length)];
    const admin = { authorization: "Bearer admin" };
    const second = await server();
    const servers = [app, second];

    const startsAt = addSeconds(now, 1);
    for (const kind of Object.keys(FACT_KINDS)) {
        const created = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: admin,
            payload: { templateId: countingTemplateOf(kind), startsAt: startsAt.toISOString() },
        });
        expect(created.statusCode, created.body).toBe(201);
    }
    advance(2);
    const players = [await player(), await player(), await player(), await player()];
    for (const owner of players) {
        await send(owner, "POST", "/role", { roleId: "writer" });
        await send(owner, "POST", "/alliance", {
            name: `Run ${owner.id.slice(0, 8)}`,
            tag: `R${players.indexOf(owner)}`,
        });
    }

    type Request = {
        owner: Player;
        method: InjectOptions["method"];
        suffix: string;
        body?: object;
    };
    const sent: Array<Request & { key: string }> = [];
    const actions: Array<(owner: Player) => Request | "prune" | "repeat"> = [
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/builds",
            body: { buildingId: pick(["alpha-producer", "storehouse", "processor", "hospital"]) },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/training",
            body: { unitId: pick(["unit-a", "unit-c"]), count: 1 + Math.floor(random() * 5) },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/research",
            body: { researchId: pick(["research-a", "research-b"]) },
        }),
        (owner) => ({ owner, method: "POST", suffix: "/items/crate-alpha/use" }),
        (owner) => ({ owner, method: "POST", suffix: "/store/crate-deal/purchase" }),
        (owner) => ({ owner, method: "POST", suffix: "/sign-in" }),
        (owner) => ({ owner, method: "POST", suffix: "/vip/daily" }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/marches",
            body: { spawnId: pick(["spawn-1", "spawn-2"]), army: { "unit-a": 1 } },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/marches",
            body: { nodeId: "node-1", army: { "unit-c": 1 } },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/marches",
            body: { baseId: pick(players).id, army: { "unit-a": 1 + Math.floor(random() * 3) } },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: "/receipts",
            body: {
                provider: "fake",
                receipt: { transactionId: randomUUID(), productId: "starter.pack" },
            },
        }),
        (owner) => ({
            owner,
            method: "POST",
            suffix: `/quests/${pick(["daily-drills", "daily-chests", "supply-check"])}/claim`,
            body: { step: 0 },
        }),
        (owner) => ({
            owner,
            method: "PATCH",
            suffix: "/profile",
            body: { name: `P${Math.floor(random() * 1e9)}` },
        }),
        (owner) => ({
            owner,
            method: "PATCH",
            suffix: "/alliance/identity",
            body: { tag: `T${Math.floor(random() * 1000)}` },
        }),
        (owner) => ({ owner, method: "GET", suffix: pick(["", "/events", "/quests", "/store"]) }),
        () => "repeat",
        () => "prune",
    ];

    for (let step = 0; step < 400; step++) {
        advance(Math.floor(random() * 600));
        const action = pick(actions)(pick(players));
        const on = pick(servers);
        if (action === "prune") {
            const pruned = await on.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            });
            expect(pruned.statusCode, pruned.body).toBe(200);
        } else if (action === "repeat") {
            const earlier = sent.length > 0 && pick(sent);
            if (earlier) {
                await send(earlier.owner, earlier.method, earlier.suffix, earlier.body, {
                    on,
                    key: earlier.key,
                });
            }
        } else {
            const key = randomUUID();
            const answer = await send(action.owner, action.method, action.suffix, action.body, {
                on,
                key,
            });
            expect(answer.statusCode, `seed ${seed}: ${answer.body}`).toBeLessThan(500);
            if (action.method !== "GET") {
                sent.push({ ...action, key });
            }
        }
    }

    const ids = players.map(({ id }) => `'${id}'`).join(", ");
    const { rows: scored } = await database.db.execute<{
        base_id: string;
        template: string;
        points: number;
    }>(`
        select progress.base_id, windows.template_id as template, progress.points::int as points
        from event_progress progress join event_windows windows on windows.id::text = progress.window_id
        where progress.base_id in (${ids}) and windows.template_id like 'count-%'
    `);
    const { rows: written } = await database.db.execute<{
        base_id: string;
        kind: string;
        count: number;
    }>(`
        select base_id, kind, count(*)::int as count from analytics_events
        where base_id in (${ids}) and occurred_at >= '${startsAt.toISOString()}'
        and kind not in ('base.founded')
        group by base_id, kind
    `);

    const byScore = Object.fromEntries(
        scored
            .filter(({ points }) => points > 0)
            .map((row) => [`${row.base_id} ${row.template}`, row.points])
    );
    const byRow = Object.fromEntries(
        written.map((row) => [`${row.base_id} ${countingTemplateOf(row.kind)}`, row.count])
    );
    expect(byRow, `seed ${seed}`).toEqual(byScore);
    expect(new Set(written.map(({ kind }) => kind)).size, `seed ${seed}`).toBeGreaterThan(5);
});
