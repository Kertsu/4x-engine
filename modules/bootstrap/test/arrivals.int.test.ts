import { randomUUID } from "node:crypto";

import {
    ArrivalService,
    DomainEventBus,
    mayJoinPlaces,
    PASS_MS,
    UNKNOWN_KINDS_CHECK_MS,
    type ArrivalKind,
} from "@4x-engine/application";
import {
    addMilliseconds,
    ARRIVAL_STAGES,
    compareScheduledArrivals,
    scheduleArrival,
    ServerBusy,
    type Clock,
    type MapPoint,
    type Repositories,
    type NotingUnitOfWork,
} from "@4x-engine/core";
import {
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
    type DatabaseLimits,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { addArrival, holdings, TEST_REPORT, testArrival, testKind } from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Longer than a test may take, so that nothing but what a test holds makes anything wait. */
const PATIENT: DatabaseLimits = {
    connectionMs: 60_000,
    queryMs: 60_000,
    lockMs: 60_000,
    transactionMs: 60_000,
    longTransactionMs: 60_000,
    idleTransactionMs: 60_000,
};

const pack = loadContentPack(fixturePack);
const start = new Date("2026-01-01T00:00:00Z");
const after = (ms: number) => addMilliseconds(start, ms);

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: Connection["db"];
/** The clock of every server of a test, unless it has its own. */
let now: Date;
const clock: Clock = { now: () => now };

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
    await openFirstWorld(database, start);
    now = after(60_000);
});

/** A server's worker, on a connection pool of its own, as on another server. */
function startWorker(
    kinds: ReadonlyArray<ArrivalKind>,
    options: {
        lockWaitMs?: number;
        batchSize?: number;
        /** Without it, a pass goes on for as long as it finds something, however slow the machine. */
        passMs?: number;
        clock?: Clock;
        limits?: Partial<DatabaseLimits>;
    } = {}
) {
    const { lockWaitMs = PATIENT.lockMs, batchSize, passMs = Infinity, limits } = options;
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl, { poolSize: 2 }), {
        ...PATIENT,
        ...limits,
    });
    // Counts the searches of the whole list.
    let dueCalls = 0;
    const counting: NotingUnitOfWork = {
        run: (work) =>
            unitOfWork.run((repositories) => {
                const arrivals = new Proxy(repositories.arrivals, {
                    get: (target, key, receiver) => {
                        if (key === "due") {
                            dueCalls += 1;
                        }
                        return Reflect.get(target, key, receiver);
                    },
                });
                return work({ ...repositories, arrivals });
            }),
        runNoting: (work, note) => unitOfWork.runNoting(work, note),
        runWithoutWorkLock: (work) => unitOfWork.runWithoutWorkLock(work),
        runLong: (work) => unitOfWork.runLong(work),
        runAlone: (work) => unitOfWork.runAlone(work),
        tryAlone: (work) => unitOfWork.tryAlone(work),
    };

    const service = new ArrivalService(
        pack,
        options.clock ?? clock,
        counting,
        new DomainEventBus(() => {}),
        kinds,
        { lockWaitMs, batchSize, passMs }
    );
    return Object.assign(service, { dueCalls: () => dueCalls });
}

/** Work of the test's own, such as a player's action that holds locks meanwhile. */
function transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return new PgUnitOfWork(database, PATIENT).run(work);
}

/** Bases saved at `start`, with nothing going on. */
async function insertBases(count: number): Promise<Array<string>> {
    const [world] = await database.select().from(schema.worlds);
    const bases = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        accountId: randomUUID(),
        homeWorldId: world.id,
        mapWorldId: world.id,
        name: `base ${index}`,
        resources: {},
        resourcesAt: start,
        buildings: {},
        x: index * 4,
        y: 0,
        version: 1,
    }));
    await database
        .insert(schema.accounts)
        .values(bases.map(({ accountId }) => ({ id: accountId, createdAt: start })));
    await database.insert(schema.bases).values(bases);

    // In id order, as arrivals list them.
    return bases.map(({ id }) => id).toSorted();
}

function add(plan: Parameters<typeof testArrival>[0]): Promise<string> {
    return transaction((repositories) => addArrival(repositories, testArrival(plan)));
}

/** The test kind's reports, as the inbox has them: which arrival, on which base, dated when. */
async function testReports() {
    const { rows } = await database.execute<{ arrivalId: string; baseId: string; at: Date }>(`
        select payload->>'arrivalId' as "arrivalId", base_id as "baseId", at from reports
        where type = '${TEST_REPORT}' order by at, base_id
    `);
    return rows.map((row) => ({ ...row, at: new Date(row.at) }));
}

async function waitingIds(): Promise<Array<string>> {
    const rows = await database.select({ id: schema.arrivals.id }).from(schema.arrivals);
    return rows.map(({ id }) => id).toSorted();
}

const point = (pointId: string, worldId = randomUUID()): MapPoint => ({ worldId, pointId });

it("applies a due arrival with nobody reading, dated its time", async () => {
    const [baseId] = await insertBases(1);
    const kind = testKind();
    const app = await createApp({
        databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock,
        // As often as a test can wait for it, on real timers.
        arrivalsPollMs: 20,
        arrivalKinds: [kind],
    });
    const dueAt = after(120_000);
    const id = await add({ dueAt, baseIds: [baseId] });

    now = after(600_000);

    await expect.poll(waitingIds, WAIT).toEqual([]);
    expect(await testReports()).toEqual([{ arrivalId: id, baseId, at: dueAt }]);
    const [base] = await database.select().from(schema.bases);
    // Settled to the arrival's time, not to when it ran.
    expect(base.resourcesAt).toEqual(dueAt);
    await app.close();
});

it("is applied once when two servers take it at the same time", async () => {
    const [baseId] = await insertBases(1);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let first = true;
    const kind = testKind({
        beforeApply: async () => {
            if (first) {
                first = false;
                entered.resolve();
                await held.promise;
            }
        },
    });
    const id = await add({ dueAt: now, baseIds: [baseId] });
    const [one, two] = [startWorker([kind]), startWorker([kind])];

    const firstPass = one.processDue();
    await entered.promise;
    // It has read the arrival too, and waits for the lock of its base.
    const secondPass = two.processDue();
    await expectRowLockWaiters(database, "bases", 1);
    held.resolve();

    expect((await firstPass).applied).toBe(1);
    expect((await secondPass).applied).toBe(0);
    expect(await testReports()).toEqual([{ arrivalId: id, baseId, at: now }]);
    expect(kind.applied).toEqual([id]);
});

describe("waits for an earlier arrival committed while it waited for its locks", () => {
    it("of the same base", async () => {
        const [baseId] = await insertBases(1);
        const kind = testKind();
        const worker = startWorker([kind]);
        const later = await add({ dueAt: now, baseIds: [baseId] });
        const earlier = randomUUID();

        const { running } = await transaction(async (repositories) => {
            await repositories.bases.lockByIds([baseId]);
            const passing = worker.processDue();
            await expectRowLockWaiters(database, "bases", 1);
            await addArrival(
                repositories,
                testArrival({ id: earlier, dueAt: after(59_999), baseIds: [baseId] })
            );
            // Not awaited here: it waits for this transaction's locks.
            return { running: passing };
        });
        const pass = await running;

        // The same pass finds the earlier one, then comes back to this one.
        expect(pass.applied).toBe(2);
        expect(kind.applied).toEqual([earlier, later]);
    });

    it("at the same map point, with no base in common", async () => {
        const [baseId, otherBaseId] = await insertBases(2);
        const spawn = point("spawn:spawn-1");
        const kind = testKind();
        const worker = startWorker([kind]);
        const later = await add({ dueAt: now, baseIds: [otherBaseId], point: spawn });
        const earlier = randomUUID();

        const { running } = await transaction(async (repositories) => {
            await repositories.bases.lockByIds([baseId]);
            // It shares the point, as every sender does.
            await addArrival(
                repositories,
                testArrival({ id: earlier, dueAt: after(59_999), baseIds: [baseId], point: spawn })
            );
            const passing = worker.processDue();
            await expectSessions(
                database,
                "wait_event_type = 'Lock' and wait_event = 'advisory'",
                1
            );
            // Not awaited here: it waits for this transaction's locks.
            return { running: passing };
        });
        const pass = await running;

        // The same pass finds the earlier one, then comes back to this one.
        expect(pass.applied).toBe(2);
        expect(kind.applied).toEqual([earlier, later]);
    });
});

it("goes before those who come to share its point while it waits for others who do", async () => {
    const [baseId] = await insertBases(1);
    const spawn = point("spawn:spawn-1");
    const kind = testKind();
    const worker = startWorker([kind]);
    const id = await add({ dueAt: now, baseIds: [baseId], point: spawn });
    const waiting = "wait_event_type = 'Lock' and wait_event = 'advisory'";

    const { running, sharing } = await transaction(async ({ arrivals }) => {
        await arrivals.sharePoint(spawn);
        const passing = worker.processDue();
        await expectSessions(database, waiting, 1);
        const next = transaction(async (repositories) => {
            await repositories.arrivals.sharePoint(spawn);
            return [...kind.applied];
        });
        // Otherwise senders who keep coming could keep it waiting without end.
        await expectSessions(database, waiting, 2);
        // Not awaited here: both wait for this transaction's lock.
        return { running: passing, sharing: next };
    });

    expect(await sharing).toEqual([id]);
    expect((await running).applied).toBe(1);
});

it("isn't held back by a name's or a block's lock on its point's key", async () => {
    const [baseId] = await insertBases(1);
    const spawn = point("spawn:spawn-1");
    const kind = testKind();
    // Gives up on its point after a moment, so a shared lock shows as nothing applied.
    const worker = startWorker([kind], { lockWaitMs: 100 });
    const id = await add({ dueAt: now, baseIds: [baseId], point: spawn });
    const holder = await database.$client.connect();
    const key = `hashtext('${spawn.worldId}' || '/' || '${spawn.pointId}')`;
    // BASE_NAME_LOCK_CLASS and BASE_BLOCK_LOCK_CLASS, on the key the point's lock has.
    await holder.query(`select pg_advisory_lock(2, ${key}), pg_advisory_lock(4, ${key})`);

    try {
        expect((await worker.processDue()).applied).toBe(1);
        expect(kind.applied).toEqual([id]);
    } finally {
        await holder.query("select pg_advisory_unlock_all()");
        holder.release();
    }
});

it("runs unrelated arrivals while one waits for its base, also at the same point of another world", async () => {
    const [heldId, otherId, thirdId] = await insertBases(3);
    const spawn = point("spawn:spawn-1");
    const kind = testKind();
    // Waits a moment for a lock, then goes on with the others.
    const worker = startWorker([kind], { lockWaitMs: 100 });
    const blocked = await add({ dueAt: after(1), baseIds: [heldId], point: spawn });
    const otherWorld = await add({
        dueAt: after(2),
        baseIds: [otherId],
        point: { ...spawn, worldId: randomUUID() },
    });
    const unrelated = await add({ dueAt: after(3), baseIds: [thirdId] });
    const heldBack = await add({ dueAt: after(4), baseIds: [otherId], point: spawn });
    now = after(10);

    const pass = await transaction(async ({ bases }) => {
        await bases.lockByIds([heldId]);
        return worker.processDue();
    });

    expect(pass.applied).toBe(2);
    expect(kind.applied).toEqual([otherWorld, unrelated]);
    expect(await waitingIds()).toEqual([blocked, heldBack].toSorted());
    expect((await worker.processDue()).applied).toBe(2);
    expect(kind.applied).toEqual([otherWorld, unrelated, blocked, heldBack]);
});

it("runs every stage at the same instant in the decided order, then ties by id", async () => {
    const [baseId] = await insertBases(1);
    const kind = testKind();
    const worker = startWorker([kind]);
    // Each later stage has lower ids, so only the stage can put it after an earlier one.
    const expected = ARRIVAL_STAGES.flatMap((stage, index) =>
        [0, 1].map((tie) =>
            testArrival({
                id: `${9 - index}0000000-0000-4000-8000-00000000000${tie}`,
                stage,
                dueAt: now,
                baseIds: [baseId],
            })
        )
    );
    for (const arrival of expected.toReversed()) {
        await transaction((repositories) => addArrival(repositories, arrival));
    }

    expect((await worker.processDue()).applied).toBe(expected.length);
    expect(kind.applied).toEqual(expected.map(({ id }) => id));
});

it("lists due arrivals in the same order as compareScheduledArrivals", async () => {
    const worldId = randomUUID();
    const arrivals = Array.from({ length: 60 }, (_, index) =>
        scheduleArrival(
            testArrival({
                stage: ARRIVAL_STAGES[index % ARRIVAL_STAGES.length],
                dueAt: after(index % 4),
                // Each at a point of its own, so none holds another back.
                point: point(`spawn:${index}`, worldId),
            })
        )
    );
    for (const arrival of arrivals) {
        await transaction(({ arrivals: list }) => list.add(arrival));
    }

    const due = await transaction(({ arrivals: list }) =>
        list.due({ now, kinds: ["test"], skipIds: [], limit: 100 })
    );

    expect(due).toEqual(
        arrivals
            .toSorted(compareScheduledArrivals)
            .map((arrival) => ({ ...arrival, failure: null, retryAt: null }))
    );
});

it("orders due times finer than a millisecond as compareScheduledArrivals does", async () => {
    // 0.4 ms and 0.6 ms after the second, as only SQL by hand could write them; the later time has
    // the lower id, so the two orders differ unless the database keeps milliseconds only.
    const [first, second] = [
        "ff000000-0000-4000-8000-000000000000",
        "00000000-0000-4000-8000-000000000000",
    ];
    const worldId = randomUUID();
    await database.execute(`
        insert into arrivals (id, kind, rank, due_at, world_id, point_id) values
            ('${first}', 'test', 50, '2026-01-01T00:00:00.0004Z', '${worldId}', 'spawn:1'),
            ('${second}', 'test', 50, '2026-01-01T00:00:00.0006Z', '${worldId}', 'spawn:2')
    `);

    const due = await transaction(({ arrivals: list }) =>
        list.due({ now, kinds: ["test"], skipIds: [], limit: 10 })
    );

    expect(due.map(({ id }) => id)).toEqual([first, second]);
    expect(due.toSorted(compareScheduledArrivals)).toEqual(due);
});

it("runs an arrival again that a crash stopped before its commit", async () => {
    const [baseId] = await insertBases(1);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let first = true;
    const kind = testKind({
        beforeApply: async () => {
            if (first) {
                first = false;
                entered.resolve();
                await held.promise;
            }
        },
    });
    const id = await add({ dueAt: now, baseIds: [baseId] });

    const crashing = startWorker([kind]).processDue();
    await entered.promise;
    // As when its server dies: Postgres ends the session and rolls its transaction back.
    expect(await terminateSessions(database, "state = 'idle in transaction'")).toBe(1);
    held.resolve();
    await expect(crashing).rejects.toMatchObject({ code: "SERVER_BUSY" });
    expect(await waitingIds()).toEqual([id]);
    expect(await testReports()).toEqual([]);

    expect((await startWorker([kind]).processDue()).applied).toBe(1);
    expect(await testReports()).toEqual([{ arrivalId: id, baseId, at: now }]);
});

describe("starts again when the bases it involves changed while it waited for their locks", () => {
    it("those it lists", async () => {
        const [baseId, addedId] = await insertBases(2);
        const kind = testKind();
        const worker = startWorker([kind]);
        const id = await add({ dueAt: now, baseIds: [baseId] });

        const { running } = await transaction(async ({ bases }) => {
            await bases.lockByIds([baseId]);
            const passing = worker.processDue();
            await expectRowLockWaiters(database, "bases", 1);
            // As a kind that changes who an arrival involves would.
            await database.execute(`
                insert into arrival_bases (arrival_id, base_id, due_at, rank)
                select id, '${addedId}', due_at, rank from arrivals where id = '${id}'
            `);
            // Not awaited here: it waits for this transaction's locks.
            return { running: passing };
        });
        const pass = await running;

        expect(pass.applied).toBe(1);
        expect(await testReports()).toEqual(
            [baseId, addedId].map((involved) => ({ arrivalId: id, baseId: involved, at: now }))
        );
    });

    it("those its kind adds", async () => {
        const [baseId, addedId] = await insertBases(2);
        let others: Array<string> = [];
        const kind = testKind({ otherBaseIds: async () => others });
        const worker = startWorker([kind]);
        const id = await add({ dueAt: now, baseIds: [baseId] });

        const { running } = await transaction(async ({ bases }) => {
            await bases.lockByIds([baseId]);
            const passing = worker.processDue();
            await expectRowLockWaiters(database, "bases", 1);
            others = [addedId];
            // Not awaited here: it waits for this transaction's locks.
            return { running: passing };
        });
        const pass = await running;

        expect(pass.applied).toBe(1);
        expect(await testReports()).toEqual(
            [baseId, addedId].map((involved) => ({ arrivalId: id, baseId: involved, at: now }))
        );
        const settled = await database.select().from(schema.bases);
        expect(settled.map(({ resourcesAt }) => resourcesAt)).toEqual([now, now]);
    });
});

it("leaves a kind it doesn't know for a newer server, which holds back its bases and point only", async () => {
    const [baseId, otherId, thirdId] = await insertBases(3);
    const spawn = point("spawn:spawn-1");
    const kind = testKind();
    const worker = startWorker([kind]);
    const unknown = await add({ kind: "newer", dueAt: after(1), baseIds: [baseId], point: spawn });
    const sameBase = await add({ dueAt: after(2), baseIds: [baseId] });
    const samePoint = await add({ dueAt: after(2), baseIds: [otherId], point: spawn });
    const unrelated = await add({ dueAt: after(2), baseIds: [thirdId] });

    const pass = await worker.processDue();

    expect(pass).toEqual({
        applied: 1,
        ended: [],
        failures: [],
        paused: [],
        delayed: [],
        unknownKinds: [{ kind: "newer", count: 1 }],
        woken: [],
    });
    expect(kind.applied).toEqual([unrelated]);
    expect(await waitingIds()).toEqual([unknown, sameBase, samePoint].toSorted());
    // Said once a minute, not on every pass.
    expect((await worker.processDue()).unknownKinds).toEqual([]);
    now = addMilliseconds(now, UNKNOWN_KINDS_CHECK_MS);
    expect((await worker.processDue()).unknownKinds).toEqual([{ kind: "newer", count: 1 }]);

    // A server that knows it applies it, and the others after it.
    const newer = testKind({ kind: "newer" });
    expect((await startWorker([kind, newer]).processDue()).applied).toBe(3);
    expect(newer.applied).toEqual([unknown]);
    expect(kind.applied).toEqual([unrelated, ...[sameBase, samePoint].toSorted()]);
});

it("goes on with the others when an arrival runs past a time limit, and tries it again later", async () => {
    const [slowBaseId, otherBaseId] = await insertBases(2);
    // Saving the report of an arrival listed here takes a second, as a long settle would.
    await database.execute(`
        create table slow_arrivals (id text primary key);
        create function slow_report() returns trigger language plpgsql as $$ begin
            if exists (select 1 from slow_arrivals where id = new.payload->>'arrivalId') then
                perform pg_sleep(1);
            end if;
            return new;
        end $$;
        create trigger slow_report before insert on reports
            for each row execute function slow_report();
    `);
    const kind = testKind();
    const worker = startWorker([kind], { limits: { queryMs: 300 } });
    const slow = await add({ dueAt: after(1), baseIds: [slowBaseId] });
    const unrelated = await add({ dueAt: after(2), baseIds: [otherBaseId] });
    await database.execute(`insert into slow_arrivals values ('${slow}')`);
    now = after(10);

    const pass = await worker.processDue();

    expect(pass.applied).toBe(1);
    expect(pass.failures).toMatchObject([
        // A time limit is noted, but never counts as a try (#256).
        { arrival: { id: slow }, error: { reason: "query_limit" }, tries: 0 },
    ]);
    expect(await waitingIds()).toEqual([slow]);
    expect((await testReports()).map(({ arrivalId }) => arrivalId)).toEqual([unrelated]);

    await database.execute("delete from slow_arrivals");
    now = after(1_010);
    expect((await worker.processDue()).applied).toBe(1);
    expect(await waitingIds()).toEqual([]);
});

it("tries a failing arrival again, more and more rarely, and holds back its bases and point only", async () => {
    const [baseId, otherId, thirdId] = await insertBases(3);
    const spawn = point("spawn:spawn-1");
    let failing = true;
    const kind = testKind({
        beforeApply: ({ arrival }) => {
            if (failing && arrival.id === broken) {
                throw new Error("broken");
            }
        },
    });
    const worker = startWorker([kind]);
    const broken = await add({ dueAt: after(1), baseIds: [baseId], point: spawn });
    const sameBase = await add({ dueAt: after(2), baseIds: [baseId] });
    const samePoint = await add({ dueAt: after(2), baseIds: [otherId], point: spawn });
    const unrelated = await add({ dueAt: after(2), baseIds: [thirdId] });

    const pass = await worker.processDue();

    expect(pass.applied).toBe(1);
    expect(kind.applied).toEqual([unrelated]);
    expect(pass.failures).toMatchObject([
        { arrival: { id: broken }, error: new Error("broken"), tries: 1, retryAt: after(61_000) },
    ]);
    // Not again before its time.
    expect((await worker.processDue()).failures).toEqual([]);
    now = after(61_000);
    expect((await worker.processDue()).failures).toMatchObject([
        { tries: 2, retryAt: after(63_000) },
    ]);
    now = after(62_000);
    expect((await worker.processDue()).failures).toEqual([]);
    expect(await waitingIds()).toEqual([broken, sameBase, samePoint].toSorted());

    failing = false;
    now = after(63_000);
    expect((await worker.processDue()).applied).toBe(3);
});

it("empties a backlog in one pass, larger than one query takes", async () => {
    const worldId = randomUUID();
    const kind = testKind();
    for (let index = 0; index < 25; index++) {
        await add({ dueAt: after(index), point: point(`spawn:${index}`, worldId) });
    }

    expect((await startWorker([kind], { batchSize: 10 }).processDue()).applied).toBe(25);
    expect(await waitingIds()).toEqual([]);
});

it("decides what is due by its own server's clock", async () => {
    const [baseId] = await insertBases(1);
    const kind = testKind();
    const id = await add({ dueAt: now, baseIds: [baseId] });
    const behind = { now: () => addMilliseconds(now, -1) };

    expect((await startWorker([kind], { clock: behind }).processDue()).applied).toBe(0);
    expect((await startWorker([kind]).processDue()).applied).toBe(1);
    expect(kind.applied).toEqual([id]);
});

/** E at a point lists L, and its kind adds H, which holds the point; A lists only H. */
async function heldPoint() {
    const [listedId, holderId] = await insertBases(2);
    const node = point("node:node-1");
    const held = holdings();
    held.hold(holderId, node);
    return { listedId, holderId, node, held };
}

/** The earlier one fails, so the later one is chosen meanwhile, and waits for its base. */
async function behindFailing(holds: boolean) {
    const { listedId, holderId, node, held } = await heldPoint();
    if (!holds) {
        held.leave(holderId);
    }
    const kind = testKind({
        ...held.kind,
        beforeApply: ({ arrival }) => {
            if (arrival.id === earlier && now < after(1_000)) {
                throw new Error("broken");
            }
        },
    });
    const worker = startWorker([kind]);
    const earlier = await add({ dueAt: after(1), baseIds: [listedId], point: node });
    const later = await add({ dueAt: after(2), baseIds: [holderId] });
    now = after(10);
    if (holds) {
        // The earlier one fails and waits for its next try, as it would lock the holder
        // too; the later one waits for it.
        expect((await worker.processDue()).applied).toBe(0);
    }

    const { running } = await transaction(async ({ bases }) => {
        await bases.lockByIds([holderId]);
        const passing = worker.processDue();
        await expectRowLockWaiters(database, "bases", 1);
        if (holds) {
            held.leave(holderId);
        } else {
            held.hold(holderId, node);
        }
        return { running: passing };
    });
    return { pass: await running, kind, worker, earlier, later };
}

it("lets a base join a place outside an arrival only while nothing earlier waits there", async () => {
    const [listedId, holderId] = await insertBases(2);
    const node = point("node:node-1");
    let failing = true;
    const kind = testKind({
        beforeApply: () => {
            if (failing) {
                throw new Error("broken");
            }
        },
    });
    const worker = startWorker([kind]);
    await add({ dueAt: after(1), baseIds: [listedId], point: node });
    now = after(10);
    await worker.processDue();
    const mayJoin = () =>
        transaction(async (repositories) => {
            await repositories.bases.lockByIds([holderId]);
            return mayJoinPlaces(repositories, { baseIds: [], points: [node] }, now);
        });

    // The arrival at the node waits: the base may not start holding it now.
    expect(await mayJoin()).toBe(false);
    failing = false;
    now = after(1_010);
    expect((await worker.processDue()).applied).toBe(1);
    expect(await mayJoin()).toBe(true);
});

it("goes past 100 and more arrivals held back only where their bases are involved", async () => {
    const [listedId, unrelatedBaseId, ...holderIds] = await insertBases(102);
    const node = point("node:node-1");
    const held = holdings();
    for (const holderId of holderIds) {
        held.hold(holderId, node);
    }
    const kind = testKind({
        ...held.kind,
        beforeApply: ({ arrival }) => {
            if (arrival.id === earlier) {
                throw new Error("broken");
            }
        },
    });
    const worker = startWorker([kind]);
    const earlier = await add({ dueAt: after(1), baseIds: [listedId], point: node });
    await transaction(async (repositories) => {
        for (const holderId of holderIds) {
            await addArrival(repositories, testArrival({ dueAt: after(2), baseIds: [holderId] }));
        }
    });
    // More than one search takes, and due after all of them.
    const unrelated = await add({ dueAt: after(3), baseIds: [unrelatedBaseId] });
    now = after(10);

    const pass = await worker.processDue();

    expect(pass.applied).toBe(1);
    expect(kind.applied).toEqual([unrelated]);
});

describe("waits for an earlier arrival at a place where its base is involved", () => {
    it("while that one waits for its locks", async () => {
        const { listedId, holderId, node, held } = await heldPoint();
        const kind = testKind(held.kind);
        const worker = startWorker([kind], { lockWaitMs: 100 });
        const earlier = await add({ dueAt: after(1), baseIds: [listedId], point: node });
        const later = await add({ dueAt: after(2), baseIds: [holderId] });
        now = after(10);

        const pass = await transaction(async ({ bases }) => {
            await bases.lockByIds([listedId]);
            return worker.processDue();
        });

        expect(pass.applied).toBe(0);
        expect((await worker.processDue()).applied).toBe(2);
        expect(kind.applied).toEqual([earlier, later]);
        // The earlier one found the holder as it was at its own time.
        const reports = await testReports();
        expect(reports.filter(({ baseId }) => baseId === holderId)).toEqual([
            { arrivalId: earlier, baseId: holderId, at: after(1) },
            { arrivalId: later, baseId: holderId, at: after(2) },
        ]);
    });

    it("while that one fails", async () => {
        const { listedId, holderId, node, held } = await heldPoint();
        let failing = true;
        const kind = testKind({
            ...held.kind,
            beforeApply: ({ arrival }) => {
                if (failing && arrival.id === earlier) {
                    throw new Error("broken");
                }
            },
        });
        const worker = startWorker([kind]);
        const earlier = await add({ dueAt: after(1), baseIds: [listedId], point: node });
        const later = await add({ dueAt: after(2), baseIds: [holderId] });
        now = after(10);

        const pass = await worker.processDue();

        expect(pass.applied).toBe(0);
        expect(pass.failures).toMatchObject([{ arrival: { id: earlier } }]);
        failing = false;
        now = after(1_010);
        expect((await worker.processDue()).applied).toBe(2);
        expect(kind.applied).toEqual([earlier, later]);
    });

    describe("starts again when its base", () => {
        it("becomes involved at the place of an earlier one", async () => {
            const { pass, kind, worker, earlier, later } = await behindFailing(false);

            expect(pass.applied).toBe(0);
            expect(kind.applied).toEqual([]);
            now = after(1_010);
            expect((await worker.processDue()).applied).toBe(2);
            expect(kind.applied).toEqual([earlier, later]);
        });

        it("stops being involved there", async () => {
            const { pass, kind, later } = await behindFailing(true);

            expect(pass.applied).toBe(1);
            expect(kind.applied).toEqual([later]);
        });
    });
});

it("goes along the arrivals of one base without searching the list for each", async () => {
    const [baseId] = await insertBases(1);
    const kind = testKind();
    const worker = startWorker([kind], { batchSize: 10 });
    const chain: Array<string> = [];
    await transaction(async (repositories) => {
        for (let index = 0; index < 200; index++) {
            chain.push(
                await addArrival(
                    repositories,
                    testArrival({ dueAt: after(index), baseIds: [baseId] })
                )
            );
        }
    });
    // Due after all of them, and involving none of their bases.
    const unrelated = await add({ dueAt: after(500), point: point("spawn:spawn-1") });
    now = after(1_000);

    expect((await worker.processDue()).applied).toBe(201);

    expect(kind.applied.filter((id) => id !== unrelated)).toEqual(chain);
    // Taken with the first search, not after the base's whole chain.
    expect(kind.applied.indexOf(unrelated)).toBeLessThan(10);
    expect(worker.dueCalls()).toBeLessThanOrEqual(201 / 10 + 2);
});

it("ends a pass after about 10 seconds while others keep coming, and the next one tries an arrival again whose base was busy", async () => {
    const baseIds = await insertBases(42);
    // Each takes half a second, by the clock that measures a pass, and then the next one is due.
    let measuredMs = 0;
    const measured = vi.spyOn(performance, "now").mockImplementation(() => measuredMs);
    onTestFinished(() => measured.mockRestore());
    let added = 1;
    const kind = testKind({
        beforeApply: async () => {
            measuredMs += 500;
            if (added < 40) {
                added += 1;
                await add({ dueAt: now, baseIds: [baseIds[added]] });
            }
        },
    });
    const worker = startWorker([kind], { lockWaitMs: 50, passMs: PASS_MS });
    const busy = await add({ dueAt: after(1), baseIds: [baseIds[0]] });
    await add({ dueAt: after(2), baseIds: [baseIds[1]] });

    const pass = await transaction(async ({ bases }) => {
        await bases.lockByIds([baseIds[0]]);
        return worker.processDue();
    });

    expect(PASS_MS).toBe(10_000);
    expect(pass.applied).toBe(20);
    expect(kind.applied).not.toContain(busy);
    // Its base is free now: first in the next pass, while the others still come.
    await worker.processDue();
    expect(kind.applied.indexOf(busy)).toBe(20);
});

describe("on a server", () => {
    it("logs what a pass did also when the pass fails", async () => {
        const baseIds = await insertBases(2);
        const failing = await add({ dueAt: after(1), baseIds: [baseIds[0]] });
        await add({ dueAt: after(2), baseIds: [baseIds[1]] });
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                if (arrival.id === failing) {
                    throw new Error("broken");
                }
                throw new ServerBusy("database_unreachable", new Error("gone"));
            },
        });
        const lines: Array<{ msg: string; arrivalId?: string }> = [];
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock,
            logger: serverLogger({ write: (line: string) => void lines.push(JSON.parse(line)) }),
            arrivalsPollMs: 20,
            arrivalKinds: [kind],
        });

        await expect.poll(() => lines.map(({ msg }) => msg), WAIT).toContain("arrivals failed");
        await app.close();

        expect(lines.filter(({ arrivalId }) => arrivalId === failing)).toMatchObject([
            { msg: expect.stringContaining("an arrival failed") },
        ]);
    });

    it("finishes the arrival in progress when it stops, and starts no other", async () => {
        const [baseId, otherId] = await insertBases(2);
        const held = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const kind = testKind({
            beforeApply: async () => {
                entered.resolve();
                await held.promise;
            },
        });
        const first = await add({ dueAt: after(1), baseIds: [baseId] });
        const second = await add({ dueAt: after(2), baseIds: [otherId] });
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock,
            arrivalsPollMs: 20,
            arrivalKinds: [kind],
        });
        await entered.promise;
        // Runs after the server's own hook, which tells the loops to stop.
        const stopping = Promise.withResolvers<void>();
        app.addHook("preClose", async () => stopping.resolve());

        const closing = app.close();
        await stopping.promise;
        held.resolve();
        await closing;

        expect(kind.applied).toEqual([first]);
        expect(await waitingIds()).toEqual([second]);
    });

    it("doesn't share the lane of maintenance, and leaves a connection for requests in a pool of three", async () => {
        const [baseId, otherId] = await insertBases(2);
        const held = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                if (arrival.baseIds.includes(otherId)) {
                    entered.resolve();
                    await held.promise;
                }
            },
        });
        const events = new DomainEventBus(() => {});
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock,
            databasePoolSize: 3,
            // A request that finds no connection fails at once, and the other lane waits for its
            // lock for as long as the test.
            databaseLimits: { connectionMs: 2000, lockMs: 60_000 },
            arrivalsPollMs: 20,
            eventFreezePollMs: 20,
            arrivalKinds: [kind],
            domainEvents: events,
        });

        await database.transaction(async (locked) => {
            // The other loops' lane waits here, as behind a long maintenance step.
            await locked.execute("lock table event_freeze_cursor in access exclusive mode");
            await expectSessions(database, "wait_event_type = 'Lock'", 1);

            await add({ dueAt: now, baseIds: [baseId] });
            await expect.poll(() => kind.applied.length, WAIT).toBe(1);

            await add({ dueAt: now, baseIds: [otherId] });
            await entered.promise;
            // Both lanes hold a connection; the third is the request's.
            expect(
                (await app.inject({ method: "POST", url: "/accounts", payload: { name: "late" } }))
                    .statusCode
            ).toBe(201);
        });
        held.resolve();
        await expect.poll(waitingIds, WAIT).toEqual([]);
        await app.close();
    });

    it("delivers what a kind publishes to the server's listeners", async () => {
        const [baseId] = await insertBases(1);
        const delivered: Array<string> = [];
        const afterCommit = Promise.withResolvers<void>();
        const events = new DomainEventBus(() => {});
        events.listen("march.dispatched", ({ payload }, context) => {
            delivered.push(payload.marchId);
            context.afterCommit(() => afterCommit.resolve());
        });
        const kind: ArrivalKind = {
            ...testKind(),
            apply: async ({ arrival, repositories }) => {
                repositories.domainEvents.publish("march.dispatched", {
                    marchId: arrival.id,
                    baseId,
                    worldId: randomUUID(),
                    target: { baseId },
                    rally: null,
                    arrivesAt: arrival.dueAt,
                    returnsAt: arrival.dueAt,
                });
                return [];
            },
        };
        const app = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock,
            arrivalsPollMs: 20,
            arrivalKinds: [kind],
            domainEvents: events,
        });

        const id = await add({ dueAt: now, baseIds: [baseId] });

        await afterCommit.promise;
        expect(delivered).toEqual([id]);
        await app.close();
    });
});
