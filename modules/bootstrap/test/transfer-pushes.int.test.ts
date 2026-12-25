import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus, type TransferView } from "@4x-engine/application";
import { addSeconds, transferArrival, type Amounts, type Transfer } from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadPack } from "../src/app.js";
import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { copyFixturePack, copyPack } from "./content-packs.js";
import { FakeNotificationAdapter } from "./fake-notification-adapter.js";
import { TEST_API, TEST_AUTH, withActionKeys } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00Z");
/** How far the clock of a server that is ahead is before the test's. */
const APART_SECONDS = 5;
/** So that a transfer takes longer than the clocks are apart. */
const SECONDS_PER_TILE = 10;
const COLLAPSE_SECONDS = 300;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
/** With the trigger, and room for many transfers, a tenth of which is tax. */
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

const later = (seconds: number) => addSeconds(now, seconds);

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    const path = join(packDir, "base.json");
    const settings = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
        path,
        JSON.stringify({
            ...settings,
            // Without the fixture's cooldown for joining alliances.
            allianceCooldownSeconds: undefined,
            transferSpeed: 3600 / SECONDS_PER_TILE,
            transferTaxPercent: 10,
            grants: { transfers: 1000 },
        })
    );
    await enable(packDir, { "transfer.received": { collapseSeconds: COLLAPSE_SECONDS } });
});

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, START);
});

const enable = (pack: string, triggers: object) =>
    writeFile(join(pack, "notifications.json"), JSON.stringify({ triggers }));

type ServerOptions = {
    adapter?: FakeNotificationAdapter | null;
    pack?: string;
    connection?: Connection["db"];
    aheadSeconds?: number;
};

/** A server on the test's database, with the engine's own triggers. */
function startServer({
    adapter = new FakeNotificationAdapter(),
    pack = packDir,
    connection = connectForTest(databaseUrl),
    aheadSeconds = 0,
}: ServerOptions = {}) {
    const loaded = loadPack(pack);
    const services = createServices({
        pack: loaded.content,
        packIdentity: loaded.version,
        clock: { now: () => later(aheadSeconds) },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(connection),
        domainEvents: new DomainEventBus(() => {}),
        auth: { ...TEST_AUTH, accountDeletionGraceDays: 0 },
        notificationAdapter: adapter ?? undefined,
    });
    const api = withActionKeys(buildApi(services, TEST_API));
    onTestFinished(() => api.close());

    return {
        api,
        services,
        dispatch: () => services.notificationDispatcher!.dispatch(),
        /** What was sent so far, in order. */
        sent: () => (adapter?.sent ?? []).map(({ message }) => message),
    };
}

type Server = ReturnType<typeof startServer>;

/** A player with a phone, and a base. */
async function player(server: Server): Promise<Player> {
    const founded = await foundPlayer(server.api);
    const registered = await server.api.inject({
        method: "PUT",
        url: "/accounts/me/devices/phone",
        headers: founded.headers,
        payload: { platform: "android", token: `token-${founded.id}` },
    });
    expect(registered.statusCode).toBe(200);
    return founded;
}

/** A server, and two players of one alliance. */
async function allies(server = startServer()) {
    const [sender, receiver] = [await player(server), await player(server)];
    await allianceOf(sender, receiver);
    return { server, sender, receiver };
}

/** Sends a transfer as its player does, and returns it as they see it. */
async function send(
    { api }: Server,
    sender: Player,
    receiver: Player,
    resources: Amounts
): Promise<TransferView> {
    const answer = await api.inject({
        method: "POST",
        url: `/bases/${sender.id}/transfers`,
        headers: sender.headers,
        payload: { toBaseId: receiver.id, resources },
    });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json<TransferView>();
}

/** A transfer under way that lands when the test says, as a send leaves it. */
async function ship(
    sender: Player,
    receiver: Player,
    { id = randomUUID(), arrivesAt, beta }: { id?: string; arrivesAt: Date; beta: number }
): Promise<Transfer> {
    const transfer: Transfer = {
        id,
        fromBaseId: sender.id,
        toBaseId: receiver.id,
        sent: { beta },
        delivered: { beta },
        sentAt: now,
        arrivesAt,
    };
    await new PgUnitOfWork(database).run(async ({ arrivals, bases, transfers }) => {
        await bases.lockByIds([sender.id, receiver.id]);
        await transfers.insert(transfer);
        await arrivals.add(transferArrival(transfer));
    });
    return transfer;
}

/** Every push in the outbox that is still to be sent, by its base. */
async function waiting() {
    const { rows } = await database.execute<{ key: string; dueAt: string; data: object }>(`
        select source_key as key, base_id as "baseId", due_at as "dueAt", data
        from notification_intents where status = 'pending' order by base_id
    `);
    return rows.map((row) => ({ ...row, dueAt: new Date(row.dueAt) }));
}

const intentCount = async () =>
    (await database.execute("select 1 from notification_intents")).rows.length;

const dataOf = ({
    id,
    fromBaseId,
    delivered,
    arrivesAt,
}: Pick<Transfer, "id" | "fromBaseId" | "delivered" | "arrivesAt">) => ({
    transferId: id,
    fromBaseId,
    delivered,
    arrivesAt: arrivesAt.toISOString(),
});

const pushOf = (receiver: Player, transfer: Transfer, dueAt = now) => ({
    key: `base:${receiver.id}:transfer`,
    baseId: receiver.id,
    dueAt,
    data: dataOf(transfer),
});

const land = async ({ services }: Server, applied = 1) =>
    expect(await services.arrivals.processDue()).toMatchObject({ applied, failures: [] });

describe("a push of a transfer", () => {
    it.each(["worker", "sender", "receiver"] as const)(
        "goes to the receiver alone and once, with what its report says (landed by the %s)",
        async (by) => {
            const { server, ...players } = await allies();
            const { sender, receiver } = players;
            const trip = await send(server, sender, receiver, { alpha: 15, beta: 40 });
            expect(await intentCount()).toBe(0);
            // Late.
            now = addSeconds(new Date(trip.arrivesAt), 30);

            if (by === "worker") {
                await land(server);
            } else {
                await players[by].reports("transfer.received");
            }
            await land(server, 0);

            expect(await server.dispatch()).toMatchObject({ sent: 1 });
            const data = {
                transferId: trip.id,
                fromBaseId: sender.id,
                delivered: { alpha: 14, beta: 36 },
                arrivesAt: trip.arrivesAt,
            };
            expect(server.sent()).toEqual([
                {
                    id: expect.any(String),
                    type: "transfer.received",
                    baseId: receiver.id,
                    worldId: expect.any(String),
                    data,
                    createdAt: now,
                },
            ]);
            const { arrivesAt, ...cargo } = data;
            expect(await receiver.reports("transfer.received")).toMatchObject([
                { at: arrivesAt, payload: cargo },
            ]);
            now = later(3600);
            expect(await server.dispatch()).toMatchObject({ sent: 0 });
            expect(await intentCount()).toBe(1);
        }
    );

    it("says no more than the report when the storage has no room for all of it", async () => {
        const { server, sender, receiver } = await allies();
        const transfer = await ship(sender, receiver, { arrivesAt: later(60), beta: 5000 });
        now = later(60);

        await land(server);

        expect(await waiting()).toEqual([pushOf(receiver, transfer)]);
        expect(await receiver.reports("transfer.received")).toMatchObject([
            { payload: { delivered: { beta: 5000 } } },
        ]);
    });

    it("isn't asked for by one that goes back, which leaves another's as it is", async () => {
        const { server, sender, receiver } = await allies();
        const landed = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
        const ended = await ship(sender, receiver, { arrivesAt: later(120), beta: 2 });
        const alone = await ship(receiver, sender, { arrivesAt: later(180), beta: 3 });
        now = later(60);
        await land(server);
        const push = pushOf(receiver, landed);
        now = later(120);

        await server.services.arrivals.cancel("operator", ended.id);
        await server.services.arrivals.cancel("operator", alone.id);

        expect(await receiver.reports("transfer.returned")).toHaveLength(2);
        expect(await waiting()).toEqual([push]);
        expect(await intentCount()).toBe(1);
    });

    it.each(["sender", "receiver"] as const)(
        "depends on the receiver's account alone (the %s's is deleted)",
        async (side) => {
            const { server, ...players } = await allies();
            const { sender, receiver } = players;
            const transfer = await ship(sender, receiver, { arrivesAt: later(600), beta: 1 });
            await server.services.accountDeletions.schedule(players[side].accountId);
            now = later(60);
            expect(await server.services.accountDeletions.deleteDue()).toMatchObject({
                deletedAccounts: 1,
            });
            now = transfer.arrivesAt;

            await land(server);

            expect(await waiting()).toEqual(side === "sender" ? [pushOf(receiver, transfer)] : []);
        }
    );
});

describe("many transfers to one base", () => {
    it("make one push within the window, with the newest", async () => {
        const { server, sender, receiver } = await allies();
        const ships = [];
        for (const [index, seconds] of [60, 100, 200, 300].entries()) {
            ships.push(
                await ship(sender, receiver, { arrivesAt: later(seconds), beta: index + 1 })
            );
        }
        now = ships[0].arrivesAt;
        await land(server);
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        const windowEnd = later(COLLAPSE_SECONDS);

        for (const { arrivesAt } of ships.slice(1)) {
            now = arrivesAt;
            await land(server);
            expect(await server.dispatch()).toMatchObject({ sent: 0, postponed: 1 });
        }

        now = addSeconds(windowEnd, -1);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
        now = windowEnd;
        expect(await server.dispatch()).toMatchObject({ sent: 1 });
        expect(server.sent().map(({ data }) => data)).toEqual([dataOf(ships[0]), dataOf(ships[3])]);
        now = later(3600);
        expect(await server.dispatch()).toMatchObject({ sent: 0 });
    });

    it("keep a push for each base", async () => {
        const { server, sender, receiver } = await allies();
        const there = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
        const back = await ship(receiver, sender, { arrivesAt: later(60), beta: 2 });
        now = later(60);

        await land(server, 2);

        const pushes = [pushOf(receiver, there), pushOf(sender, back)];
        expect(await waiting()).toEqual(
            pushes.toSorted((left, right) => (left.baseId < right.baseId ? -1 : 1))
        );
    });

    it("that land at one instant leave the one of the last id, whichever was sent last", async () => {
        const { server, sender, receiver } = await allies();
        const [first, last] = [randomUUID(), randomUUID()].toSorted();
        const arrivesAt = later(60);
        const newest = await ship(sender, receiver, { id: last, arrivesAt, beta: 2 });
        await ship(sender, receiver, { id: first, arrivesAt, beta: 1 });
        now = later(60);

        await land(server, 2);

        expect(await waiting()).toEqual([pushOf(receiver, newest)]);
    });

    it("leave the newest by the game's time when an earlier landing is late", async () => {
        const { server, sender, receiver } = await allies();
        const early = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
        const newest = await ship(sender, receiver, { arrivesAt: later(61), beta: 2 });
        await breakPushesOf(early);
        now = later(70);
        // The later one waits for the one that fails, on the worker and for a request.
        expect(await server.services.arrivals.processDue()).toMatchObject({ applied: 0 });
        expect(await intentCount()).toBe(0);
        await repairPushes();
        now = later(10);

        await land(server, 2);

        expect(await waiting()).toEqual([pushOf(receiver, newest)]);
    });
});

it("lets a client that follows the docs keep the newest of one instant", async () => {
    const ahead = startServer({ aheadSeconds: APART_SECONDS });
    const behind = startServer();
    const { sender, receiver } = await allies(ahead);
    const other = await player(ahead);
    const [first, last] = [randomUUID(), randomUUID()].toSorted();
    const arrivesAt = later(60);
    await ship(sender, receiver, { id: first, arrivesAt, beta: 1 });
    const newest = await ship(other, receiver, { id: last, arrivesAt, beta: 2 });
    now = arrivesAt;
    // The sender of the last one is busy, so the server that is ahead lands only the first.
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        await bases.lockByIds([other.id]);
        await expect(ahead.services.arrivals.processDue()).rejects.toMatchObject({
            code: "SERVER_BUSY",
        });
    });
    await ahead.dispatch();
    await land(behind);
    now = later(3600);
    await behind.dispatch();

    const pushes = [...ahead.sent(), ...behind.sent()];
    expect(pushes.map(({ data }) => data.arrivesAt)).toEqual([
        arrivesAt.toISOString(),
        arrivesAt.toISOString(),
    ]);
    expect(+pushes[1].createdAt).toBeLessThan(+pushes[0].createdAt);
    // What the docs tell a client: of the same `arrivesAt`, the greater `transferId`, as text.
    const idOf = ({ data }: (typeof pushes)[number]) => JSON.stringify(data.transferId);
    const [kept] = pushes.toSorted((a, b) => (idOf(a) > idOf(b) ? -1 : 1));
    expect(kept.data).toEqual(dataOf(newest));
});

/** Makes the landing of this transfer fail once its push is written. */
const breakPushesOf = ({ fromBaseId, delivered }: Transfer) =>
    database.execute(`
        create function break_push() returns trigger language plpgsql as $$ begin
            if new.data->>'fromBaseId' = '${fromBaseId}'
                and new.data->'delivered' = '${JSON.stringify(delivered)}'::jsonb then
                raise exception 'told to fail';
            end if;
            return new;
        end $$;
        create trigger break_push after insert or update on notification_intents
            for each row execute function break_push();
    `);

const repairPushes = () => database.execute("drop trigger break_push on notification_intents");

it("leaves one push when the landing fails and is tried again", async () => {
    const { server, sender, receiver } = await allies();
    const transfer = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
    await breakPushesOf(transfer);
    now = later(60);
    expect(await server.services.arrivals.processDue()).toMatchObject({
        applied: 0,
        failures: [{}],
    });
    expect(await intentCount()).toBe(0);
    await repairPushes();
    now = later(10);

    await land(server);

    expect(await waiting()).toEqual([pushOf(receiver, transfer)]);
    expect(await receiver.reports("transfer.received")).toHaveLength(1);
    expect(await server.dispatch()).toMatchObject({ sent: 1 });
});

it("is sent by another server when the one that landed it dies before", async () => {
    const { server, sender, receiver } = await allies();
    const transfer = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
    now = later(60);
    await land(server);
    await server.api.close();

    const other = startServer();
    await land(other, 0);

    expect(await other.dispatch()).toMatchObject({ sent: 1 });
    expect(other.sent()).toMatchObject([{ baseId: receiver.id, data: dataOf(transfer) }]);
});

/** The queries of a landing, by the receiver's settings too. */
async function queriesOf(options: ServerOptions, disabled: Array<string> = []) {
    const connection = connectForTest(databaseUrl, { poolSize: 1 });
    const client = await connection.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const { server, sender, receiver } = await allies(startServer({ ...options, connection }));
    if (disabled.length > 0) {
        const saved = await server.api.inject({
            method: "PUT",
            url: `/bases/${receiver.id}/notification-settings`,
            headers: receiver.headers,
            payload: { disabled },
        });
        expect(saved.statusCode, saved.body).toBe(200);
    }
    const { arrivesAt } = await ship(sender, receiver, { arrivesAt: later(60), beta: 1 });
    now = arrivesAt;
    queries.mockClear();
    await land(server);
    const count = queries.mock.calls.length;

    return { count, pushes: (await waiting()).filter(({ key }) => key.includes(receiver.id)) };
}

it("costs two queries, and none when it is off by the pack or without an adapter", async () => {
    const without = await queriesOf({ adapter: null });
    expect(without.pushes).toEqual([]);
    const pack = await copyPack(packDir);
    onTestFinished(() => rm(pack, { force: true, recursive: true }));
    await enable(pack, {});
    expect(await queriesOf({ pack })).toEqual(without);

    const on = await queriesOf({});

    expect(on.pushes).toHaveLength(1);
    // Who gets it, and whether they turned it off; the push.
    expect(on.count).toBe(without.count + 2);
    // Whether they turned it off; any push of the key taken back.
    const off = await queriesOf({}, ["transfer.received"]);
    expect(off).toEqual({ count: on.count, pushes: [] });
});

it("leaves exactly the newest push of each base, whatever is sent, goes back and lands", async () => {
    const seed = Date.now() % 1_000_000;
    let state = seed;
    // A small generator (mulberry32), so that a failure's seed runs it again.
    const below = (limit: number) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
    };
    const pick = <Item>(items: ReadonlyArray<Item>) => items[below(items.length)];

    const servers = [startServer(), startServer({ aheadSeconds: APART_SECONDS })];
    const players: Array<Player> = [];
    for (let index = 0; index < 4; index += 1) {
        players.push(await player(servers[0]));
    }
    await allianceOf(players[0], ...players.slice(1));
    const sent: Array<Transfer> = [];
    const wentBack = new Set<string>();

    const sendAny = async (sender: Player) => {
        const others = players.filter((other) => other !== sender);
        const trip = await send(pick(servers), sender, pick(others), { beta: 1 });
        const [sentAt, arrivesAt] = [new Date(trip.sentAt), new Date(trip.arrivesAt)];
        sent.push({ ...trip, sentAt, arrivesAt });
        // Often another one that lands at the same instant.
        if (below(2) === 0) {
            const to = players.find(({ id }) => id === trip.toBaseId)!;
            const from = pick(players.filter((other) => other !== to));
            sent.push(await ship(from, to, { arrivesAt, beta: 10 + below(90) }));
        }
    };
    /** Sends one back that is due by then, unless it has landed or waits for another. */
    const endAny = async () => {
        const due = sent.filter(({ id, arrivesAt }) => arrivesAt <= now && !wentBack.has(id));
        const { id } = due.length > 0 ? pick(due.slice(-4)) : { id: randomUUID() };
        try {
            await pick(servers).services.arrivals.cancel("operator", id);
            wentBack.add(id);
        } catch (error) {
            expect(error).toMatchObject({
                code: expect.stringMatching(/^ARRIVAL_(NOT_FOUND|WAITING)$/),
            });
        }
    };
    const landSome = () =>
        pick([
            () => Promise.all(servers.map(({ services }) => services.arrivals.processDue())),
            () => pick(servers).services.arrivals.processDue(),
            // A request that catches up.
            () => pick(players).reports("transfer.received"),
        ])();
    /** What the newest landing at each base says, by the order of the game. */
    const newest = async () => {
        const { rows } = await database.execute<{ id: string }>("select id from arrivals");
        const left = new Set(rows.map(({ id }) => id));
        const landed = sent
            .filter(({ id }) => !left.has(id) && !wentBack.has(id))
            .toSorted((a, b) => +a.arrivesAt - +b.arrivesAt || (a.id < b.id ? -1 : 1));
        return new Map(landed.map((transfer) => [transfer.toBaseId, dataOf(transfer)]));
    };
    const check = async () => {
        const pushes = (await waiting()).map(({ baseId, data }) => [baseId, data] as const);
        expect(new Map(pushes), `seed ${seed}`).toEqual(await newest());
        expect(await intentCount(), `seed ${seed}`).toBe(pushes.length);
    };

    for (let round = 0; round < 40; round += 1) {
        // One send of each player at most: their bases take turns.
        await Promise.all(players.filter(() => below(2) === 0).map(sendAny));
        now = later(below(120));
        await Promise.all([landSome(), landSome(), endAny()]);
        await check();
    }

    now = later(24 * 3600);
    await Promise.all(servers.map(({ services }) => services.arrivals.processDue()));
    expect(wentBack.size, `seed ${seed}`).toBeGreaterThan(0);
    expect((await newest()).size).toBe(players.length);
    await check();
}, 180_000);
