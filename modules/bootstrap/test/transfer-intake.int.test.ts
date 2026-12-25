import { rm } from "node:fs/promises";

import { addSeconds, gamePeriodAt, total, type Amounts, type Base } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { addArrival, testArrival } from "./arrival-kinds.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { randomFrom } from "./seeded-random.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** How far the clock of the server `ahead` is before that of `behind`. */
const APART_SECONDS = 5;
const step = { buildSeconds: 60 };
const intake = (transferIntake: number) => ({ grants: { transferIntake } });
const time = { dayStartsAtHourUtc: 4, weekStartsOn: "monday" as const };
/** A base has no limit until it has a depot or the role `hermit`. */
const files = {
    resources: [
        { id: "wood", starting: 100_000, defaultStorage: 1_000_000 },
        { id: "food", starting: 100_000, defaultStorage: 1_000_000 },
    ],
    buildings: [
        { id: "hall", startingLevel: 1, levels: [step] },
        {
            id: "depot",
            levels: [
                { ...step, ...intake(30) },
                { ...step, ...intake(60) },
            ],
        },
    ],
    items: [{ id: "permit", effect: { type: "perk", seconds: 60, ...intake(40) } }],
    roles: [{ id: "hermit", ...intake(0) }],
    time,
    base: { grants: { marches: 1, transfers: 1000 }, transferSpeed: 1, transferTaxPercent: 25 },
};
const DAY_SECONDS = 86_400;

/** The time of the server `behind`: a minute after a new day, another one for each test. */
let now = new Date("2026-01-01T04:01:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let behind: FastifyInstance;
let ahead: FastifyInstance;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await createPack(files);
    try {
        const serverWith = (skewSeconds: number) =>
            createApp({
                databaseUrl,
                contentPackDir: directory,
                authSecret: "test",
                adminToken: "admin",
                clock: { now: () => addSeconds(now, skewSeconds) },
            });
        behind = await serverWith(0);
        ahead = await serverWith(APART_SECONDS);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await ahead?.close();
    await behind?.close();
    await postgres?.stop();
});

const dayOf = (at: Date) => gamePeriodAt("daily", time, at).startsAt;

beforeEach(() => {
    now = addSeconds(dayOf(now), DAY_SECONDS + 60);
});

/** Saves `changes` to the player's base. */
const change = ({ id }: Player, changes: Partial<Base>) =>
    transactions.run(async ({ bases }) => {
        const saved = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...saved, ...changes });
    });
const stored = async ({ id }: Player) =>
    (await transactions.run(({ bases }) => bases.findById(id)))!;
const noParts = {
    role: false,
    perks: false,
    beginnerProtection: false,
    buildingIds: [],
    researchIds: [],
};
const counted = async ({ id }: Player) =>
    (await transactions.run(({ bases }) => bases.findReceiver(id, noParts)))!.intake;

const depot = (level: number) => ({ buildings: { hall: [1], depot: [level] } });

/** Allies: as many senders as asked for, and a receiver with these changes. */
async function allies(changes: Partial<Base>, senders = 1) {
    const receiver = await foundPlayer(behind);
    await change(receiver, changes);
    const others = await Promise.all(Array.from({ length: senders }, () => foundPlayer(behind)));
    await allianceOf(receiver, ...others);
    return { receiver, senders: others, sender: others[0] };
}

const send = (sender: Player, receiver: Pick<Player, "id">, resources: Amounts, on = behind) =>
    on.inject({
        method: "POST",
        url: `/bases/${sender.id}/transfers`,
        headers: sender.headers,
        payload: { toBaseId: receiver.id, resources },
    });

const sends = async (...order: Parameters<typeof send>) => {
    const response = await send(...order);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string; sentAt: string; arrivesAt: string; delivered: Amounts }>();
};

const refusal = async (...order: Parameters<typeof send>) => {
    const response = await send(...order);
    const { message: _, ...answer } = response.json();
    return { status: response.statusCode, ...answer };
};
const reached = (intakeLeft: number) => ({
    status: 409,
    error: "RECEIVER_INTAKE_REACHED",
    intakeLeft,
});

it("takes exactly the limit after tax, shipments on the way included, and not one more", async () => {
    const { sender, receiver } = await allies(depot(1));
    // 20 and 8 arrive as 15 and 6.
    await sends(sender, receiver, { wood: 20, food: 8 });
    const before = await stored(sender);

    expect(await refusal(sender, receiver, { wood: 8, food: 5 })).toEqual(reached(9));
    // Nothing is paid, sent or counted.
    expect(await stored(sender)).toEqual(before);
    const list = await behind.inject({
        url: `/bases/${sender.id}/transfers`,
        headers: sender.headers,
    });
    expect(list.json().transfers).toHaveLength(1);
    expect(await counted(receiver)).toEqual({ day: dayOf(now), received: 21 });

    await sends(sender, receiver, { wood: 8, food: 4 });
    expect(await counted(receiver)).toEqual({ day: dayOf(now), received: 30 });
    expect(await refusal(sender, receiver, { wood: 1 })).toEqual(reached(0));
});

it("has no limit without a source, and lets nothing in at 0", async () => {
    const open = await allies({});
    await sends(open.sender, open.receiver, { wood: 50_000 });
    expect(await counted(open.receiver)).toEqual({ day: dayOf(now), received: 37_500 });

    const closed = await allies({ role: "hermit" });
    expect(await refusal(closed.sender, closed.receiver, { wood: 1 })).toEqual(reached(0));
    expect(await counted(closed.receiver)).toBeNull();
});

it("counts what came before a limit appeared that day", async () => {
    const { sender, receiver } = await allies({});
    await sends(sender, receiver, { wood: 24 });
    await change(receiver, depot(1));
    expect(await refusal(sender, receiver, { wood: 16, food: 1 })).toEqual(reached(12));
    await sends(sender, receiver, { wood: 16 });
});

it("goes by the grants the receiver has now, and changes only its counter", async () => {
    const minute = { startedAt: now, endsAt: addSeconds(now, 60) };
    const job = { id: crypto.randomUUID(), buildingId: "depot", slot: 0, targetLevel: 2 };
    const { sender, receiver } = await allies({
        ...depot(1),
        perks: [{ itemId: "permit", ...minute }],
        buildQueue: [{ ...job, ...minute, endsAt: addSeconds(now, 120) }],
    });
    const before = await stored(receiver);

    // 30 and 40 of the perk, then 30 when it ended, then 60 once the build is done.
    expect(await refusal(sender, receiver, { wood: 100 })).toEqual(reached(70));
    now = addSeconds(now, 60);
    expect(await refusal(sender, receiver, { wood: 100 })).toEqual(reached(30));
    now = addSeconds(now, 60);
    await sends(sender, receiver, { wood: 40 });
    expect(await refusal(sender, receiver, { wood: 100 })).toEqual(reached(30));

    expect(await stored(receiver)).toEqual(before);
    expect(await counted(receiver)).toEqual({ day: dayOf(now), received: 30 });
});

it("sends while something overdue at the receiver can't be processed", async () => {
    const { sender, receiver } = await allies(depot(1));
    const stuck = testArrival({ kind: "unknown", dueAt: now, baseIds: [receiver.id] });
    await transactions.run((repositories) => addArrival(repositories, stuck));
    await sends(sender, receiver, { wood: 4 });
    expect(await refusal(sender, receiver, { wood: 40 })).toEqual(reached(27));
    await transactions.run(({ arrivals }) => arrivals.remove(stuck.id));
});

it("keeps the counter when the receiver is saved", async () => {
    const { sender, receiver } = await allies(depot(1));
    await sends(sender, receiver, { wood: 20 });
    const settled = await behind.inject({
        method: "PUT",
        url: `/bases/${receiver.id}/formations/0`,
        headers: receiver.headers,
        payload: { army: {}, defends: false },
    });
    expect(settled.statusCode, settled.body).toBe(200);
    expect(await counted(receiver)).toEqual({ day: dayOf(now), received: 15 });
});

it("tells a sender of the limit last, and only of an ally's", async () => {
    const { sender, receiver } = await allies({ role: "hermit" });
    const stranger = await foundPlayer(behind);

    expect(await refusal(stranger, receiver, { wood: 1 })).toEqual({
        status: 409,
        error: "NOT_SAME_ALLIANCE",
    });
    expect(await refusal(sender, receiver, { wood: 1_000_000 })).toEqual({
        status: 409,
        error: "INSUFFICIENT_RESOURCES",
    });
});

it("never lets two senders at once past the limit", async () => {
    const { senders, receiver } = await allies(depot(1), 2);
    const answers = await behindBaseLock(database.db, receiver.id, () =>
        senders.map((sender) => send(sender, receiver, { wood: 24 }))
    );
    const refused = answers.filter(({ statusCode }) => statusCode === 409);
    expect(answers.filter(({ statusCode }) => statusCode === 201)).toHaveLength(1);
    expect(refused.map((answer) => answer.json())).toMatchObject([
        { error: "RECEIVER_INTAKE_REACHED", intakeLeft: 12 },
    ]);
    expect(await counted(receiver)).toEqual({ day: dayOf(now), received: 18 });
});

it("starts again with the game's new day, which isn't midnight", async () => {
    const { sender, receiver } = await allies(depot(1));
    await sends(sender, receiver, { wood: 40 });
    const newDay = addSeconds(dayOf(now), DAY_SECONDS);

    now = addSeconds(newDay, -4 * 3600);
    expect(now.toISOString()).toContain("T00:00:00");
    expect(await refusal(sender, receiver, { wood: 1 })).toEqual(reached(0));
    now = addSeconds(newDay, -1);
    expect(await refusal(sender, receiver, { wood: 1 })).toEqual(reached(0));
    now = newDay;
    await sends(sender, receiver, { wood: 40 });
    expect(await counted(receiver)).toEqual({ day: newDay, received: 30 });
});

it("doesn't start the day before again on a server whose clock is behind", async () => {
    const { sender, senders, receiver } = await allies(depot(1), 2);
    await sends(sender, receiver, { wood: 40 });
    const newDay = addSeconds(dayOf(now), DAY_SECONDS);

    now = addSeconds(newDay, -2);
    expect(await refusal(sender, receiver, { wood: 1 }, behind)).toEqual(reached(0));
    await sends(senders[1], receiver, { wood: 20 }, ahead);
    // The new day has begun for this receiver, so it is that one it still has room in.
    expect(await refusal(sender, receiver, { wood: 24 }, behind)).toEqual(reached(15));
    const late = await sends(sender, receiver, { wood: 20 }, behind);
    expect(late.sentAt).toBe(newDay.toISOString());

    now = addSeconds(newDay, 1);
    expect(await refusal(sender, receiver, { wood: 1 }, behind)).toEqual(reached(0));
    expect(await counted(receiver)).toEqual({ day: newDay, received: 30 });
});

it("still counts a shipment that an operator cancels", async () => {
    const { sender, receiver } = await allies({ role: "hermit" });
    await change(receiver, { role: null, ...depot(1) });
    const { id, arrivesAt } = await sends(sender, receiver, { wood: 40 });
    const { day } = (await counted(receiver))!;
    now = new Date(arrivesAt);
    const cancelled = await behind.inject({
        method: "POST",
        url: `/admin/arrivals/${id}/cancel`,
        headers: { authorization: "Bearer admin" },
    });
    expect(cancelled.statusCode, cancelled.body).toBeLessThan(300);

    expect((await stored(sender)).resources.wood).toBe(100_000);
    expect(await counted(receiver)).toEqual({ day, received: 30 });
});

it.each([1, 2, 3])(
    "never passes a limit, whoever sends from which server across a new day (seed %i)",
    async (seed) => {
        const below = randomFrom(seed);
        const { senders, receiver: small } = await allies(depot(1), 6);
        const [large, open] = senders;
        await change(large, depot(2));
        const receivers = [
            { player: small, limit: 30 },
            { player: large, limit: 60 },
            { player: open, limit: Infinity },
        ];
        const newDay = addSeconds(dayOf(now), DAY_SECONDS);
        /** What was accepted, by receiver and the day it was sent on. */
        const accepted = new Map<string, number>();
        const seen = { sent: 0, refused: 0, onNewDay: 0 };

        // From both servers in the old day, through the seconds they disagree, to both in the new.
        for (let second = -12; second <= 12; second++) {
            now = addSeconds(newDay, second);
            const order = async (receiver: Player, sender: Player, server: FastifyInstance) => {
                const cargo = { wood: 1 + below(12), food: 1 + below(8) };
                const response = await send(sender, receiver, cargo, server);
                if (response.statusCode !== 201) {
                    expect(response.json()).toMatchObject({ error: "RECEIVER_INTAKE_REACHED" });
                    seen.refused++;
                    return;
                }

                const { delivered, sentAt } = response.json<{
                    delivered: Amounts;
                    sentAt: string;
                }>();
                const key = `${receiver.id} ${dayOf(new Date(sentAt)).toISOString()}`;
                accepted.set(key, (accepted.get(key) ?? 0) + total(delivered));
                seen.sent++;
                if (server === behind && now < newDay && new Date(sentAt) >= newDay) {
                    seen.onNewDay++;
                }
            };
            if (second === -3) {
                // The server behind sends right after the one ahead has begun the new day.
                await order(open, senders[2], ahead);
                await order(open, senders[3], behind);
            }
            await Promise.all(
                Array.from({ length: 1 + below(4) }, () => {
                    const receiver = receivers[below(receivers.length)].player;
                    const others = senders.filter(({ id }) => id !== receiver.id);
                    return order(
                        receiver,
                        others[below(others.length)],
                        below(2) === 0 ? ahead : behind
                    );
                })
            );

            for (const { player, limit } of receivers) {
                const count = await counted(player);
                if (count) {
                    const key = `${player.id} ${count.day.toISOString()}`;
                    expect(count.received, `at ${second}`).toBe(accepted.get(key));
                    expect(count.received).toBeLessThanOrEqual(limit);
                }
            }
        }

        for (const { player, limit } of receivers) {
            for (const [key, received] of accepted) {
                if (key.startsWith(player.id)) {
                    expect(received).toBeLessThanOrEqual(limit);
                }
            }
        }
        expect(new Set([...accepted.keys()].map((key) => key.split(" ")[1])).size).toBe(2);
        expect(Math.min(seen.sent, seen.refused, seen.onNewDay)).toBeGreaterThan(0);
    }
);
