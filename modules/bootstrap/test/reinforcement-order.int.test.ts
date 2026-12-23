import { fileURLToPath } from "node:url";

import { addSeconds, type Reinforcement } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const start = new Date("2026-01-01T00:00:00Z");

/** When the deployments of `fought` are recalled and home, in seconds after `start`. */
const RECALLED = 120;
const HOME = 180;
/** Maintenance settles a base once something it hasn't saved is this old. */
const PRUNE_MARGIN = 70;

const LOWER_ID = "00000000-0000-4000-8000-000000000001";
const HIGHER_ID = "ffffffff-ffff-4fff-bfff-ffffffffffff";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: Connection["db"];
let unitOfWork: PgUnitOfWork;
let app: FastifyInstance;
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = start;
    const databaseUrl = await postgres.createDatabase();
    app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        maintenanceToken: "maintenance",
        pruneMarginMs: PRUNE_MARGIN * 1000,
        accountDeletionGraceDays: 0,
        clock: { now: () => now },
    });
    onTestFinished(() => app.close());
    database = connectForTest(databaseUrl);
    unitOfWork = new PgUnitOfWork(database);
});

type Player = Awaited<ReturnType<typeof player>>;

async function player() {
    const { headers } = await createAccount(app);
    const created = await app.inject({ method: "POST", url: "/bases", headers });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();

    return {
        id,
        /** Reading the quests settles the base and always saves it, and no other. */
        save: () => app.inject({ url: `/bases/${id}/quests`, headers }),
        recall: (reinforcementId: string) =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/reinforcements/${reinforcementId}/recall`,
                headers,
            }),
        askToDelete: () =>
            app.inject({ method: "POST", url: "/accounts/me/deletion", headers, payload: {} }),
    };
}

const maintain = () =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

/**
 * A deployment that fought at its host and was then recalled. Once it is home, the host's next
 * save writes its fight and the sender's its return.
 */
const fought = (id: string, sender: Player, host: Player, startedAt = start): Reinforcement => ({
    id,
    senderBaseId: sender.id,
    hostBaseId: host.id,
    army: { "unit-a": 1 },
    modifiers: [],
    startedAt,
    arrivesAt: addSeconds(start, 60),
    recall: { at: addSeconds(start, RECALLED), returnsAt: addSeconds(start, HOME) },
    returned: false,
    defences: [
        {
            attackId: crypto.randomUUID(),
            attackerBaseId: crypto.randomUUID(),
            at: addSeconds(start, 90),
            winner: "defender",
            lost: {},
        },
    ],
});

const insert = (...rows: Array<Reinforcement>) =>
    unitOfWork.run(async ({ reinforcements }) => {
        for (const row of rows) {
            await reinforcements.insert(row);
        }
    });

/**
 * Two deployments of one sender at one host: the host has the one with the higher id first, and
 * the table the other.
 */
async function twoDeployments() {
    const host = await player();
    const sender = await player();
    await insert(
        fought(LOWER_ID, sender, host, addSeconds(start, 1)),
        fought(HIGHER_ID, sender, host)
    );

    return { host, sender };
}

/** Sessions that wait for a reinforcement. */
const WAITING = `wait_event_type = 'Lock' and query like '%"reinforcements"%'`;

const lockSql = (id: string) => `select from reinforcements where id = '${id}' for update`;

/**
 * Holds the row `heldId` until `first` and then `second` wait for a reinforcement, and returns
 * their answers. The one that waited first gets the row, and goes on while the other still holds
 * what it had taken before.
 */
async function behindReinforcement<First, Second>(
    heldId: string,
    first: () => Promise<First>,
    second: () => Promise<Second>
): Promise<[First, Second]> {
    const started: Array<Promise<unknown>> = [];
    const begin = <Result>(work: () => Promise<Result>) => {
        const result = work();
        started.push(result);
        return result;
    };

    try {
        const [firstResult, secondResult] = await database.transaction(async (holder) => {
            await holder.execute(lockSql(heldId));
            const firstStarted = begin(first);
            await expectSessions(database, WAITING, 1);
            const secondStarted = begin(second);
            await expectSessions(database, WAITING, 2);
            // In an array: the holder must not wait for them.
            return [[firstStarted], [secondStarted]] as const;
        });
        return [await firstResult[0], await secondResult[0]];
    } finally {
        await Promise.allSettled(started);
    }
}

/** How many deployments their senders have saved as home. */
async function returnedCount() {
    const { rows } = await database.execute("select from reinforcements where returned");
    return rows.length;
}

it("saves a host and its sender at once", async () => {
    const { host, sender } = await twoDeployments();
    now = addSeconds(start, HOME);

    const answers = await behindReinforcement(HIGHER_ID, host.save, sender.save);

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await returnedCount()).toBe(2);
});

it("saves two bases at once that are each other's host and sender", async () => {
    const [one, other] = [await player(), await player()];
    await insert(fought(HIGHER_ID, other, one), fought(LOWER_ID, one, other));
    now = addSeconds(start, HOME);

    const answers = await behindReinforcement(HIGHER_ID, one.save, other.save);

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await returnedCount()).toBe(2);
});

it("lets a host recall a third deployment while the sender of two saves", async () => {
    const { host, sender } = await twoDeployments();
    const third = { ...fought(crypto.randomUUID(), await player(), host), recall: null };
    await insert(third);
    now = addSeconds(start, HOME);

    const answers = await behindReinforcement(
        HIGHER_ID,
        () => host.recall(third.id),
        () => sender.save()
    );

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await returnedCount()).toBe(2);
});

it("deletes a host's account while the sender saves", async () => {
    const { host, sender } = await twoDeployments();
    expect((await host.askToDelete()).statusCode).toBe(201);
    // Before maintenance would settle the host: its deletion is what saves it.
    now = addSeconds(start, RECALLED + PRUNE_MARGIN - 1);

    const [maintained, saved] = await behindReinforcement(HIGHER_ID, maintain, sender.save);

    expect(maintained.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
    expect(saved.statusCode).toBe(200);
    expect(await returnedCount()).toBe(2);
});

it("settles a host in maintenance while the sender saves", async () => {
    const { sender } = await twoDeployments();
    // Late enough to settle the host, and too early for the sender.
    now = addSeconds(start, HOME + PRUNE_MARGIN - 1);

    const [maintained, saved] = await behindReinforcement(HIGHER_ID, maintain, sender.save);

    expect(maintained.statusCode).toBe(200);
    expect(maintained.json()).toMatchObject({ settledBases: 1 });
    expect(saved.statusCode).toBe(200);
    expect(await returnedCount()).toBe(2);
});

it("takes the rows by id, whatever their order in the table", async () => {
    const [host, sender] = [await player(), await player()];
    await insert(fought(HIGHER_ID, sender, host), fought(LOWER_ID, sender, host));
    now = addSeconds(start, HOME);

    let saving: ReturnType<Player["save"]> | undefined;
    try {
        await database.transaction(async (holder) => {
            await holder.execute(lockSql(LOWER_ID));
            saving = host.save();
            await expectSessions(database, WAITING, 1);

            // Free: the save waits for the lower one first, and holds nothing yet.
            const { rows } = await holder.execute(`${lockSql(HIGHER_ID)} skip locked`);
            expect(rows).toHaveLength(1);
        });
    } finally {
        await Promise.allSettled([saving]);
    }

    expect((await saving)?.statusCode).toBe(200);
});
