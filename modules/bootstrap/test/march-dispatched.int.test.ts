import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    DomainEventBus,
    type DomainEvent,
    type ListenerContext,
    type MarchDispatched,
    type MarchRecalled,
    type RallyRecalled,
} from "@4x-engine/application";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const waitSeconds = 300;

type Listener = (event: DomainEvent, context: ListenerContext) => Promise<void> | void;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;
let database: ReturnType<typeof connect>;
/** What the app's only listener does; each test sets its own. */
let listener: Listener;
let afterCommitFailures: Array<unknown>;
const bus = new DomainEventBus((error) => afterCommitFailures.push(error));
bus.listen("march.dispatched", (event, context) => listener(event, context));
let recallListener: (event: DomainEvent<"march.recalled">) => void;
bus.listen("march.recalled", (event) => recallListener(event));
let rallyListener: (event: DomainEvent<"rally.recalled">) => void;
bus.listen("rally.recalled", (event) => rallyListener(event));

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await copyFixturePack();
    try {
        const basePath = join(directory, "base.json");
        const settings = JSON.parse(await readFile(basePath, "utf8"));
        await writeFile(
            basePath,
            JSON.stringify({
                ...settings,
                rallyWaitSeconds: [waitSeconds],
                grants: { marches: 5, rallySize: 100 },
            })
        );
        app = await createApp({
            databaseUrl,
            contentPackDir: directory,
            authSecret: "test",
            domainEvents: bus,
        });
        database = connect(databaseUrl);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await app?.close();
    await database?.close();
    await postgres?.stop();
});

beforeEach(() => {
    listener = () => {};
    recallListener = () => {};
    rallyListener = () => {};
    afterCommitFailures = [];
});

/** A player with a base of 10 units. */
async function player() {
    const { headers } = await createAccount(app);
    const base = (await app.inject({ method: "POST", url: "/bases", headers })).json<{
        id: string;
        mapWorldId: string;
    }>();
    await new PgUnitOfWork(database.db).run(async ({ bases }) => {
        const stored = (await bases.findByIdForUpdate(base.id))!;
        await bases.update({ ...stored, units: { "unit-a": 10 } });
    });
    return { id: base.id, mapWorldId: base.mapWorldId, headers, url: `/bases/${base.id}` };
}

type Player = Awaited<ReturnType<typeof player>>;

const post = (owner: Player, path: string, payload: object, key = crypto.randomUUID()) =>
    app.inject({
        method: "POST",
        url: `${owner.url}${path}`,
        headers: { ...owner.headers, "idempotency-key": key },
        payload,
    });

async function allies(leader: Player, joiner: Player) {
    const created = await post(leader, "/alliance", { name: `allies-${leader.id}` });
    expect(created.statusCode).toBe(201);
    await post(joiner, "/alliance/request", { allianceId: created.json().id });
    const approved = await post(leader, "/alliance/approve", { baseId: joiner.id });
    expect(approved.statusCode).toBe(200);
}

type MarchView = { id: string; arrivesAt: string; returnsAt: string; launchAt?: string };

/** The newest march of the base in a response. */
const sentMarch = (body: { marches: Array<MarchView> }) => body.marches.at(-1)!;

/** What a listener should get for `march`, sent by `sender`. */
const expected = (
    sender: Player,
    march: MarchView,
    target: MarchDispatched["target"],
    rally: MarchDispatched["rally"] = null
): MarchDispatched => ({
    marchId: march.id,
    baseId: sender.id,
    worldId: sender.mapWorldId,
    target,
    rally,
    arrivesAt: new Date(march.arrivesAt),
    returnsAt: new Date(march.returnsAt),
});

it("publishes march.dispatched once for every march that leaves", async () => {
    const [sender, defender, joiner] = [await player(), await player(), await player()];
    await allies(sender, joiner);
    const events: Array<MarchDispatched> = [];
    const marchesSeen: Array<boolean> = [];
    listener = async ({ payload }, { repositories }) => {
        events.push(payload);
        // In the transaction, after the save: the march is there.
        const base = await repositories.bases.findById(payload.baseId);
        marchesSeen.push(base!.marches.some((march) => march.id === payload.marchId));
    };
    const army = { "unit-a": 1 };

    const encounter = await post(sender, "/marches", { spawnId: "spawn-1", army });
    const gather = await post(sender, "/marches", { nodeId: "node-1", army });
    const attack = await post(sender, "/marches", { baseId: defender.id, army });
    const rally = await post(sender, "/rallies", { baseId: defender.id, army, waitSeconds });
    const rallyMarch = sentMarch(rally.json());
    const joined = await post(joiner, `/rallies/${rallyMarch.id}/join`, { army });

    for (const answer of [encounter, gather, attack, rally, joined]) {
        expect(answer.statusCode).toBe(201);
    }
    const rallyOf = (leads: boolean) => ({
        id: rallyMarch.id,
        launchAt: new Date(rallyMarch.launchAt!),
        leads,
    });
    expect(events).toEqual([
        expected(sender, sentMarch(encounter.json()), { spawnId: "spawn-1" }),
        expected(sender, sentMarch(gather.json()), { nodeId: "node-1" }),
        expected(sender, sentMarch(attack.json()), { baseId: defender.id }),
        expected(sender, rallyMarch, { baseId: defender.id }, rallyOf(true)),
        expected(joiner, sentMarch(joined.json()), { baseId: defender.id }, rallyOf(false)),
    ]);
    expect(marchesSeen).toEqual([true, true, true, true, true]);
});

it("publishes march.recalled once for every march called back", async () => {
    const [sender, defender] = [await player(), await player()];
    const events: Array<MarchRecalled> = [];
    recallListener = ({ payload }) => void events.push(payload);
    const army = { "unit-a": 1 };
    const targets = [{ spawnId: "spawn-1" }, { nodeId: "node-1" }, { baseId: defender.id }];
    const expectedEvents: Array<MarchRecalled> = [];

    for (const target of targets) {
        const { id } = sentMarch((await post(sender, "/marches", { ...target, army })).json());
        const key = crypto.randomUUID();
        for (const status of [200, 200]) {
            const recalled = await post(sender, `/marches/${id}/recall`, {}, key);
            expect(recalled.statusCode, recalled.body).toBe(status);
        }
        const again = await post(sender, `/marches/${id}/recall`, {});
        expect(again.json().error).toBe("MARCH_NOT_RECALLABLE");
        expectedEvents.push({ marchId: id, baseId: sender.id, target });
    }

    expect(events).toEqual(expectedEvents);
});

it("publishes rally.recalled once for a rally its leader calls off, not for a joiner", async () => {
    const [leader, joiner, defender] = [await player(), await player(), await player()];
    await allies(leader, joiner);
    const events: Array<RallyRecalled> = [];
    rallyListener = ({ payload }) => void events.push(payload);
    const army = { "unit-a": 1 };
    const expectedEvents: Array<RallyRecalled> = [];

    for (const target of [{ spawnId: "spawn-1" }, { baseId: defender.id }]) {
        const sent = await post(leader, "/rallies", { ...target, army, waitSeconds });
        const { id } = sentMarch(sent.json());
        expect((await post(joiner, `/rallies/${id}/join`, { army })).statusCode).toBe(201);
        const turned = await post(joiner, `/rallies/${id}/recall`, {});
        expect(turned.statusCode, turned.body).toBe(200);
        expect(events).toEqual(expectedEvents);

        const key = crypto.randomUUID();
        for (const status of [200, 200]) {
            const recalled = await post(leader, `/rallies/${id}/recall`, {}, key);
            expect(recalled.statusCode, recalled.body).toBe(status);
        }
        expectedEvents.push({ rallyId: id, target });
        expect(events).toEqual(expectedEvents);
    }
});

it("publishes nothing for a march that isn't sent, or for a repeat", async () => {
    const sender = await player();
    const listened = vi.fn();
    listener = listened;
    const key = crypto.randomUUID();

    const refused = await post(sender, "/marches", { spawnId: "spawn-1", army: { "unit-a": 11 } });
    const sent = await post(sender, "/marches", { spawnId: "spawn-1", army: { "unit-a": 1 } }, key);
    const repeat = await post(
        sender,
        "/marches",
        { spawnId: "spawn-1", army: { "unit-a": 1 } },
        key
    );

    expect(refused.json().error).toBe("INSUFFICIENT_UNITS");
    expect([sent.statusCode, repeat.statusCode]).toEqual([201, 201]);
    expect(repeat.headers["idempotent-replayed"]).toBe("true");
    expect(listened).toHaveBeenCalledTimes(1);
});

it("takes the march back when a listener fails, and runs no after-commit work", async () => {
    const sender = await player();
    const afterCommit = vi.fn();
    listener = (_event, context) => {
        context.afterCommit(afterCommit);
        throw new Error("the listener fails");
    };

    const failed = await post(sender, "/marches", { spawnId: "spawn-1", army: { "unit-a": 1 } });
    await bus.idle();

    expect(failed.statusCode).toBe(500);
    const base = (await app.inject({ url: sender.url, headers: sender.headers })).json();
    expect(base.marches).toEqual([]);
    expect(base.units).toMatchObject({ "unit-a": 10 });
    expect(afterCommit).not.toHaveBeenCalled();
});

it("answers the player while after-commit work runs, also when it fails", async () => {
    const sender = await player();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    listener = (_event, { afterCommit }) => {
        afterCommit(async () => {
            await released;
            throw new Error("after the commit");
        });
    };

    const sent = await post(sender, "/marches", { spawnId: "spawn-1", army: { "unit-a": 1 } });
    expect(sent.statusCode).toBe(201);
    release();
    await bus.idle();

    expect(afterCommitFailures).toEqual([new Error("after the commit")]);
    const base = (await app.inject({ url: sender.url, headers: sender.headers })).json();
    expect(base.marches).toHaveLength(1);
});
