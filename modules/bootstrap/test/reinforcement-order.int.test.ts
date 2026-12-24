import { fileURLToPath } from "node:url";

import { addSeconds, reinforcementArrival, type Reinforcement } from "@4x-engine/core";
import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { addArrival, testArrival, testKind, type TestKind } from "./arrival-kinds.js";
import { createApp } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres, WAIT } from "./test-database.js";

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
let databaseUrl: string;
/** The kind of arrival that `app` and every other server of a test knows. */
let kind: TestKind;
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = start;
    databaseUrl = await postgres.createDatabase();
    kind = testKind();
    app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        maintenanceToken: "maintenance",
        pruneMarginMs: PRUNE_MARGIN * 1000,
        accountDeletionGraceDays: 0,
        arrivalKinds: [kind],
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
        save: (on = app) => on.inject({ url: `/bases/${id}/quests`, headers }),
        recall: (reinforcementId: string) =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/reinforcements/${reinforcementId}/recall`,
                headers,
            }),
        /** Sends all its troops to the other base. */
        attack: async (other: { id: string }) => {
            const sent = await app.inject({
                method: "POST",
                url: `/bases/${id}/marches`,
                headers,
                payload: { baseId: other.id, army: { "unit-a": 1 } },
            });
            expect(sent.statusCode, sent.body).toBe(201);
            const [march] = sent.json<{ marches: Array<{ id: string; arrivesAt: string }> }>()
                .marches;
            return { id: march.id, arrivesAt: new Date(march.arrivesAt) };
        },
        recallMarch: (marchId: string, on = app) =>
            on.inject({ method: "POST", url: `/bases/${id}/marches/${marchId}/recall`, headers }),
        stored: async () => (await unitOfWork.run(({ bases }) => bases.findById(id)))!,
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
    arrived: true,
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

    const answers = await behindReinforcement(
        HIGHER_ID,
        () => host.save(),
        () => sender.save()
    );

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await returnedCount()).toBe(2);
});

it("saves two bases at once that are each other's host and sender", async () => {
    const [one, other] = [await player(), await player()];
    await insert(fought(HIGHER_ID, other, one), fought(LOWER_ID, one, other));
    now = addSeconds(start, HOME);

    const answers = await behindReinforcement(
        HIGHER_ID,
        () => one.save(),
        () => other.save()
    );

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

    const [maintained, saved] = await behindReinforcement(HIGHER_ID, maintain, () => sender.save());

    expect(maintained.json()).toMatchObject({ deletedAccounts: 1, failedAccountDeletions: 0 });
    expect(saved.statusCode).toBe(200);
    expect(await returnedCount()).toBe(2);
});

it("settles a host in maintenance while the sender saves", async () => {
    const { sender } = await twoDeployments();
    // Late enough to settle the host, and too early for the sender.
    now = addSeconds(start, HOME + PRUNE_MARGIN - 1);

    const [maintained, saved] = await behindReinforcement(HIGHER_ID, maintain, () => sender.save());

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

it("saves a deployment wiped out at its host without waiting for its sender's base", async () => {
    const [host, sender] = [await player(), await player()];
    const row = fought(LOWER_ID, sender, host);
    await insert({ ...row, recall: null, defences: [] });

    // Its sender's action holds its own base meanwhile, and may come to wait for the host's.
    await database.transaction(async (holder) => {
        await holder.execute(`select from bases where id = '${sender.id}' for update`);
        const saving = unitOfWork.run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(host.id))!;
            await bases.update({ ...base, reinforcements: [row] });
        });
        await expect(saving).resolves.toBeUndefined();
    });

    expect(await unitOfWork.run((each) => each.reinforcements.findById(row.id))).toEqual(row);
});

it.each([
    ["earlier", -10, RECALLED - 10],
    ["at the same moment", 0, RECALLED],
    ["later", 10, RECALLED],
])("saves a fight and its end when a recall %s is stored", async (_when, offset, kept) => {
    const [host, sender] = [await player(), await player()];
    const row = fought(LOWER_ID, sender, host);
    // Its way home is a second shorter, to tell the stored recall from the saved end.
    const recall = {
        at: addSeconds(start, RECALLED + offset),
        returnsAt: addSeconds(start, HOME + offset - 1),
    };
    await insert({ ...row, recall, defences: [] });

    await unitOfWork.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(host.id))!;
        await bases.update({ ...base, reinforcements: [row] });
    });

    const saved = (await unitOfWork.run((each) => each.reinforcements.findById(row.id)))!;
    expect(saved.defences).toEqual(row.defences);
    expect(saved.recall).toEqual(offset > 0 ? row.recall : recall);
    expect(saved.recall!.at).toEqual(addSeconds(start, kept));
});

/** Two hosts, in the order an arrival saves them, with a deployment each of one shared sender. */
async function twoHosts() {
    const [first, second] = [await player(), await player()].toSorted((left, right) =>
        left.id < right.id ? -1 : 1
    );
    const sender = await player();
    await insert(fought(HIGHER_ID, sender, first), fought(LOWER_ID, sender, second));

    return { first, second, shared: sender };
}

/** The same for two senders, with a deployment each at one shared host. */
async function twoSenders() {
    const [first, second] = [await player(), await player()].toSorted((left, right) =>
        left.id < right.id ? -1 : 1
    );
    const host = await player();
    await insert(fought(HIGHER_ID, first, host), fought(LOWER_ID, second, host));

    return { first, second, shared: host };
}

/** Adds an arrival of these bases, due now. */
const arrive = (...bases: Array<Player>) =>
    unitOfWork.run((repositories) =>
        addArrival(
            repositories,
            testArrival({ dueAt: now, baseIds: bases.map(({ id }) => id).toSorted() })
        )
    );

/** Troops of the first that reach the second now: a real arrival, which writes a row of its own. */
const reach = (sender: Player, host: Player) =>
    unitOfWork.run(async ({ arrivals, bases, reinforcements }) => {
        const between = "88888888-8888-4888-8888-888888888888";
        const row = { ...fought(between, sender, host), arrivesAt: now, arrived: false };
        const sent = { ...row, recall: null, defences: [] };
        await bases.lockByIds([sender.id, host.id]);
        await reinforcements.insert(sent);
        await arrivals.add(reinforcementArrival(sent));
    });

it.each([
    ["an arrival of two hosts while the sender", twoHosts, arrive],
    ["an arrival of two senders while the host", twoSenders, arrive],
    ["troops from one host to another while the sender", twoHosts, reach],
    ["troops from one sender to another while the host", twoSenders, reach],
])("applies %s they share saves", async (_name, found, add) => {
    const { first, second, shared } = await found();
    now = addSeconds(start, HOME + 2);
    await add(first, second);
    // For a server whose clock is behind, the arrival isn't due yet: the shared base doesn't wait
    // for it.
    const behind = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        arrivalKinds: [kind],
        clock: { now: () => addSeconds(now, -1) },
    });
    onTestFinished(() => behind.close());

    // The read of one of the two applies the arrival first, which saves both.
    const answers = await behindReinforcement(
        HIGHER_ID,
        () => first.save(),
        () => shared.save(behind)
    );

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await database.select().from(schema.arrivals)).toEqual([]);
    expect(await returnedCount()).toBe(2);
});

/** The lock at which the test holds a recall in the middle, and then lets it go on. */
const GATE = 7_000_003;

it("applies an arrival of a host and a defender while the attacker recalls its march", async () => {
    const [host, defender, attacker] = [await player(), await player(), await player()];
    now = addSeconds(start, HOME);
    await database.execute(`update bases set units = '{"unit-a": 1}' where id = '${attacker.id}'`);
    const { id: marchId, arrivesAt } = await attacker.attack(defender);
    // At the host is a deployment of the attacker, home by now: both their saves write it.
    await insert(fought(HIGHER_ID, attacker, host));
    now = arrivesAt;
    await arrive(host, defender);
    const before = (await defender.stored()).resources;
    // On a server whose clock is behind, it isn't too late to recall the march.
    const behind = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        arrivalKinds: [kind],
        clock: { now: () => addSeconds(now, -1) },
    });
    onTestFinished(() => behind.close());
    await database.execute(`
        create function wait_at_gate() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(${GATE});
            return null;
        end $$;
        create trigger wait_at_gate after delete on base_attacks
            for each row execute function wait_at_gate();
    `);

    const started: Array<ReturnType<Player["save"]>> = [];
    try {
        await database.transaction(async (holder) => {
            await holder.execute(`select pg_advisory_xact_lock(${GATE})`);
            // It has removed the attack, and not yet written its own reinforcement. It holds the
            // defender too, so the arrival waits before it has locked anything it needs.
            started.push(attacker.recallMarch(marchId, behind));
            await expectSessions(database, "wait_event = 'advisory'", 1);
            started.push(host.save());
            await expectSessions(
                database,
                `wait_event_type = 'Lock' and wait_event <> 'advisory'
                    and query like '%from "bases"%for update'`,
                1
            );
        });
    } finally {
        await Promise.allSettled(started);
    }

    const answers = await Promise.all(started);
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(await returnedCount()).toBe(1);
    expect(await database.select().from(schema.arrivals)).toEqual([]);
    // The march turned around, so it took nothing.
    expect((await defender.stored()).resources.beta).toBe(before.beta);
});

it("leaves an arrival whose bases' reinforcement is held for later, and applies the others", async () => {
    const { first, second } = await twoHosts();
    const unrelated = await player();
    now = addSeconds(start, HOME);
    const held = await arrive(first, second);
    const listed = async () =>
        (await database.select().from(schema.arrivals)).map(({ id, tries, failures }) => ({
            id,
            tries,
            failures,
        }));

    await database.transaction(async (holder) => {
        await holder.execute(lockSql(HIGHER_ID));
        const worker = await createApp({
            databaseUrl,
            contentPackDir,
            authSecret: "test",
            clock: { now: () => now },
            // Longer than the test waits, so that only the worker's own limit ends its wait.
            databaseLimits: { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 },
            arrivalKinds: [kind],
            arrivalsPollMs: 20,
        });
        onTestFinished(() => worker.close());
        await expectSessions(database, WAITING, 1);
        await arrive(unrelated);

        // Waiting for it is no failure.
        await expect.poll(listed, WAIT).toEqual([{ id: held, tries: 0, failures: 0 }]);
    });

    await expect.poll(listed, WAIT).toEqual([]);
    expect(kind.applied.at(-1)).toBe(held);
});
