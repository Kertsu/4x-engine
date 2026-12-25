import { randomUUID } from "node:crypto";

import {
    ENDS_WITHIN_MS,
    PASS_MS,
    PAUSE_HOLD_MS,
    RETRY_SLICE_MS,
    RETRY_SLICE_TRIES,
    STUCK_AFTER_MS,
    WAKE_GAP_MS,
    type ArrivalPass,
    type ArrivalService,
} from "@4x-engine/application";
import {
    addMilliseconds,
    LONGEST_RETRY_MS,
    MAX_TRIES,
    MS_PER_DAY,
    RESTING_RETRY_MS,
    RESTING_SPREAD_MS,
    restingRetryMs,
    ServerBusy,
} from "@4x-engine/core";
import { PgUnitOfWork } from "@4x-engine/persistence";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
    add,
    after,
    arrivalDatabase,
    endedArrivals,
    insertBases,
    listed,
    PATIENT,
    settledAt,
    slowDown,
    speedUp,
    start,
    startWorker,
    testReports,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import {
    holdings,
    TEST_ENDED_REPORT,
    testKind,
    type TestKind,
    type TestKindOptions,
} from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { terminateSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Time that only the test moves, for the clock of the servers and for what they measure alike, so
 * that a slow machine changes nothing. Returns what lets some of it pass.
 */
function virtualTime(): (ms: number) => void {
    let measuredMs = 0;
    const measured = vi.spyOn(performance, "now").mockImplementation(() => measuredMs);
    onTestFinished(() => measured.mockRestore());

    return (ms) => {
        measuredMs += ms;
        state.now = addMilliseconds(state.now, ms);
    };
}

/** Lets a try of an arrival in `slow` run into a time limit after `limitMs`. */
function runsLong(
    slow: ReadonlySet<string>,
    id: string,
    pass: (ms: number) => void,
    limitMs: number,
    then?: () => void
) {
    if (slow.has(id)) {
        pass(limitMs);
        then?.();
        throw new ServerBusy("query_limit", null);
    }
}

/** Runs a pass a second for `ms` of virtual time, as the loop does; returns all that failed. */
async function passASecond(
    worker: ArrivalService,
    pass: (ms: number) => void,
    ms: number,
    look: (result: ArrivalPass) => void = () => {}
): Promise<ArrivalPass["failures"]> {
    const until = state.now.getTime() + ms;
    const failures: ArrivalPass["failures"] = [];
    while (state.now.getTime() < until) {
        const startedAt = state.now.getTime();
        const result = await worker.processDue();
        failures.push(...result.failures);
        look(result);
        pass(1_000 - ((state.now.getTime() - startedAt) % 1_000));
    }
    return failures;
}

/** Whether each of the arrivals has failed. */
async function allFailed(ids: ReadonlySet<string>): Promise<boolean> {
    const rows = await Promise.all([...ids].map((id) => listed(state, id)));
    return rows.every((row) => row !== null && row.failedAt !== null);
}

function quantile(values: ReadonlyArray<number>, share: number): number {
    return values.toSorted((left, right) => left - right)[Math.floor(share * (values.length - 1))];
}

/** A kind whose arrivals in `broken` fail with `error` until they are taken out of it. */
function failingKind(broken: Set<string>, error = () => new Error("broken")): TestKind {
    return testKind({
        beforeApply: ({ arrival }) => {
            if (broken.has(arrival.id)) {
                throw error();
            }
        },
    });
}

/** Moves the clock to the arrival's next try. */
async function toNextTry(id: string) {
    const row = await listed(state, id);
    state.now = row?.retryAt ?? state.now;
}

/** The arrivals' tries, in their order. */
async function triesOf(ids: ReadonlyArray<string>) {
    return Promise.all(ids.map(async (id) => (await listed(state, id))?.tries));
}

/** The arrivals by their next try. */
async function byNextTry(ids: ReadonlyArray<string>): Promise<Array<string>> {
    const rows = await Promise.all(ids.map(async (id) => ({ id, row: await listed(state, id) })));
    return rows
        .toSorted(
            (left, right) =>
                (left.row?.retryAt?.getTime() ?? 0) - (right.row?.retryAt?.getTime() ?? 0)
        )
        .map(({ id }) => id);
}

/**
 * Runs `pass` at each next try of the arrivals until its kind has failed each MAX_TRIES times, by
 * its own backoff: from then on, while their kind is paused, they rest.
 */
async function untilResting(pass: () => Promise<unknown>, ids: ReadonlyArray<string>) {
    for (let passes = 0; passes < 40 * MAX_TRIES; passes++) {
        const rows = await Promise.all(ids.map(async (id) => listed(state, id)));
        const backingOff = rows.filter((row) => row !== null && row.failures < MAX_TRIES);
        if (backingOff.length === 0) {
            return;
        }
        // Their next try, or a second on: their tries' share of the time has to come back too.
        const next = Math.min(...backingOff.map((row) => row!.retryAt?.getTime() ?? 0));
        state.now = new Date(Math.max(state.now.getTime() + 1_000, next));
        await pass();
    }
    throw new Error("the arrivals don't rest");
}

/** Until when the test kind's pause holds. */
async function pausedUntil(): Promise<Date> {
    const { rows } = await state.database.execute<{ until: string }>(
        "select held_until as until from arrival_pauses where kind = 'test'"
    );
    return new Date(rows[0].until);
}

/**
 * Arrivals of the test kind, each of one of `baseIds` if given, that failed 8 times and rest, with
 * the kind paused for PAUSE_HOLD_MS: their rests end at `retryAt`, or over `spreadMs` from then.
 * Returns their ids, by when their rests end.
 */
async function insertResting(
    count: number,
    {
        baseIds,
        retryAt,
        spreadMs = 0,
    }: { baseIds?: ReadonlyArray<string>; retryAt: Date; spreadMs?: number }
): Promise<Array<string>> {
    const ids = Array.from({ length: count }, () => randomUUID());
    const failedAt = addMilliseconds(state.now, -60_000);
    const rows = ids.map((id, index) => {
        const rest = addMilliseconds(retryAt, Math.floor((index * spreadMs) / count));
        return `('${id}', 'test', 50, '${after(0).toISOString()}', '${rest.toISOString()}', 1, ${MAX_TRIES + 2}, 'often',
            'Error: broken', '${addMilliseconds(failedAt, -60_000).toISOString()}', '${failedAt.toISOString()}')`;
    });
    await state.database.execute(`
        insert into arrivals (id, kind, rank, due_at, retry_at, tries, failures, failure_group,
            last_error, first_failed_at, failed_at)
        values ${rows.join(", ")}
    `);
    if (baseIds) {
        await state.database.execute(`
            insert into arrival_bases (arrival_id, base_id, due_at, rank)
            values ${ids.map((id, index) => `('${id}', '${baseIds[index]}', '${after(0).toISOString()}', 50)`).join(", ")}
        `);
    }
    await state.database.execute(`
        insert into arrival_pauses (kind, held_until)
        values ('test', '${addMilliseconds(state.now, PAUSE_HOLD_MS).toISOString()}')
        on conflict (kind) do update set held_until = excluded.held_until
    `);

    return ids;
}

/** Fails its first MAX_TRIES - 1 tries, a pass and a wait each. */
async function failAllButLast(worker: { processDue: () => Promise<unknown> }, id: string) {
    for (let tries = 1; tries < MAX_TRIES; tries++) {
        await worker.processDue();
        await toNextTry(id);
    }
}

it("never counts a database problem that passes by itself as a try, nor ends the arrival", async () => {
    const [baseId] = await insertBases(state, 1);
    const broken = new Set<string>();
    // As Postgres reports a deadlock.
    const kind = failingKind(broken, () =>
        Object.assign(new Error("deadlock detected"), { code: "40P01" })
    );
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    broken.add(id);

    for (let pass = 0; pass < MAX_TRIES * 2; pass++) {
        const { delayed, failures, ended } = await worker.processDue();
        expect(delayed).toMatchObject([{ arrival: { id } }]);
        expect(failures).toEqual([]);
        expect(ended).toEqual([]);
    }
    expect(await listed(state, id)).toMatchObject({ tries: 0, lastError: null });

    broken.delete(id);
    expect((await worker.processDue()).applied).toBe(1);
    expect(kind.ended).toEqual([]);
});

it("ends a failing arrival safely right after its last try, about 30 seconds after its first, and frees its bases with it", async () => {
    const [baseId] = await insertBases(state, 1);
    const broken = new Set<string>();
    const kind = failingKind(broken);
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    const next = await add(state, { dueAt: after(2), baseIds: [baseId] });
    broken.add(id);
    const firstFailure = state.now;

    const waits: Array<number> = [];
    for (let tries = 1; tries < MAX_TRIES; tries++) {
        const { failures, applied, ended } = await worker.processDue();
        expect(failures).toMatchObject([{ arrival: { id }, tries, endsNext: false }]);
        expect([applied, ended]).toEqual([0, []]);
        // Not again before its time.
        expect((await worker.processDue()).failures).toEqual([]);
        waits.push(failures[0].retryAt.getTime() - state.now.getTime());
        await toNextTry(id);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(state.now.getTime() - firstFailure.getTime()).toBe(31_000);

    // The last try fails too, and only that ends it.
    const pass = await worker.processDue();

    expect(pass.failures).toMatchObject([{ arrival: { id }, tries: MAX_TRIES, endsNext: true }]);
    expect(pass.ended).toMatchObject([{ id }]);
    // The next one of its base runs in the same pass: the ending freed the base.
    expect(pass.applied).toBe(1);
    expect(kind.ended).toEqual([id]);
    expect(kind.applied).toEqual([next]);
    expect(await testReports(state, TEST_ENDED_REPORT)).toEqual([
        { arrivalId: id, baseId, at: after(1) },
    ]);
    expect(await waitingIds(state)).toEqual([]);
    expect(await endedArrivals(state)).toMatchObject([
        { id, how: "failed", tries: MAX_TRIES, lastError: "Error: broken", baseIds: [baseId] },
    ]);
    expect(await settledAt(state, baseId)).toEqual(after(2));
});

it("tries an arrival again, instead of ending it, when its server stopped between its last try and its ending", async () => {
    const [baseId] = await insertBases(state, 1);
    const stopping = new AbortController();
    let tries = 0;
    const kind = testKind({
        beforeApply: () => {
            tries += 1;
            if (tries === MAX_TRIES) {
                // The server is told to stop during its last try, as in a deploy.
                stopping.abort(new Error("stopping"));
            }
            throw new Error("broken");
        },
    });
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    await failAllButLast(worker, id);

    await expect(worker.processDue({ signal: stopping.signal })).rejects.toThrow("stopping");
    expect(kind.ended).toEqual([]);

    // A fixed server, an hour later.
    state.now = addMilliseconds(state.now, 60 * 60_000);
    const fixed = testKind();
    const pass = await startWorker(state, [fixed]).processDue();

    expect([pass.applied, pass.ended]).toEqual([1, []]);
    expect(fixed.applied).toEqual([id]);
    expect(await endedArrivals(state)).toEqual([]);
});

it("tries an arrival again, instead of ending it, when its ending would come more than 5 seconds after its last try", async () => {
    const [baseId] = await insertBases(state, 1);
    const held = Promise.withResolvers<void>();
    const moved = Promise.withResolvers<void>();
    let tries = 0;
    let ending = false;
    const kind = testKind({
        beforeApply: () => {
            tries += 1;
            // What comes after its last try is its ending.
            ending = tries === MAX_TRIES;
            throw new Error("broken");
        },
        // Asked for first when the ending plans its locks: it waits there, before taking any,
        // until the clock has moved, as when a lock or a slow read holds it up.
        otherBaseIds: async () => {
            if (ending) {
                ending = false;
                held.resolve();
                await moved.promise;
            }
            return [];
        },
    });
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    await failAllButLast(worker, id);

    const passing = worker.processDue();
    await held.promise;
    state.now = addMilliseconds(state.now, ENDS_WITHIN_MS + 1);
    moved.resolve();
    const pass = await passing;

    expect(pass.failures).toMatchObject([{ arrival: { id }, tries: MAX_TRIES, endsNext: true }]);
    expect(pass.ended).toEqual([]);
    expect(kind.ended).toEqual([]);
    // At its next try it is tried first, and ended right after that try.
    await toNextTry(id);
    const next = await worker.processDue();
    expect(next.failures).toMatchObject([{ arrival: { id }, endsNext: true }]);
    expect(next.ended).toMatchObject([{ id }]);
    expect(tries).toBe(MAX_TRIES + 1);
});

it("applies an arrival whose last try works, instead of ending it", async () => {
    const [baseId] = await insertBases(state, 1);
    const broken = new Set<string>();
    const kind = failingKind(broken);
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    broken.add(id);
    await failAllButLast(worker, id);

    broken.delete(id);
    const pass = await worker.processDue();

    expect([pass.applied, pass.ended]).toEqual([1, []]);
    expect(kind.ended).toEqual([]);
});

it("counts the tries of every server and of a restarted one together", async () => {
    const [baseId] = await insertBases(state, 1);
    const broken = new Set<string>();
    const kind = failingKind(broken);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    broken.add(id);

    // A new worker each time: another server, or this one after a restart.
    for (let tries = 1; tries < MAX_TRIES; tries++) {
        const { failures } = await startWorker(state, [kind]).processDue();
        expect(failures).toMatchObject([{ tries }]);
        // No server takes it before its next try.
        expect(
            await transaction(state, ({ arrivals }) =>
                arrivals.due({
                    now: state.now,
                    kinds: ["test"],
                    skipIds: [],
                    failed: "briefly",
                    limit: 10,
                })
            )
        ).toEqual([]);
        await toNextTry(id);
    }

    expect((await startWorker(state, [kind]).processDue()).ended).toMatchObject([{ id }]);
});

it("notes a failure once when two servers note it at once, counted as a try or not", async () => {
    const [baseId] = await insertBases(state, 1);
    const unitOfWork = new PgUnitOfWork(state.database, PATIENT);

    for (const counted of [true, false]) {
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        const failure = {
            group: "brief" as const,
            lastError: "Error: broken",
            failedAt: state.now,
            retryAt: state.now,
            counted,
            timedOut: false,
        };

        const noted = await Promise.all(
            [0, 0].map(() =>
                unitOfWork.run(({ arrivals }) =>
                    arrivals.recordFailure(id, { tries: 0, failedAt: null }, failure)
                )
            )
        );

        expect(noted.filter(Boolean)).toHaveLength(1);
        expect(await listed(state, id)).toMatchObject({ tries: counted ? 1 : 0 });
    }
});

it("keeps the database's reason and code as the last error, not the values the arrival wrote", async () => {
    const [baseId] = await insertBases(state, 1);
    const secret = "a value of the arrival's";
    const kind = testKind({
        // Writes a value the database refuses, as a kind with a mistake would.
        beforeApply: async ({ repositories }) => {
            await repositories.reports.add([
                {
                    baseId: secret,
                    report: { id: "report", type: "test", at: after(1), payload: {}, read: false },
                },
            ]);
        },
    });
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

    const { failures } = await startWorker(state, [kind]).processDue();

    expect(failures).toMatchObject([{ arrival: { id }, counted: true }]);
    const lastError = (await listed(state, id))?.lastError ?? "";
    expect(lastError).toBe("22P02: invalid input syntax for type uuid");
    expect(lastError).not.toContain(secret);
});

describe("an arrival whose work runs past a time limit", () => {
    /** Below the second a slow report takes. */
    const limits = { queryMs: 300 };

    it("is never ended, however long its own work runs past the limit on a quick database, and is applied once it is quick", async () => {
        const [baseId] = await insertBases(state, 1);
        const kind = testKind();
        const worker = startWorker(state, [kind], { limits });
        const slow = await add(state, { dueAt: after(1), baseIds: [baseId] });
        await slowDown(state, [slow]);
        const firstFailure = state.now;

        // Its first tries as they come, then a try every five minutes for an hour.
        let failures = 0;
        while (state.now.getTime() - firstFailure.getTime() < 60 * 60_000) {
            const pass = await worker.processDue();
            expect(pass.ended).toEqual([]);
            failures += pass.failures.length;
            if (failures < 2 * MAX_TRIES) {
                // Its next try, or a few seconds on: each slow try is paid back first.
                await toNextTry(slow);
                state.now = addMilliseconds(state.now, 5_000);
            } else {
                state.now = addMilliseconds(state.now, 5 * 60_000);
            }
        }
        expect(await listed(state, slow)).toMatchObject({
            tries: 0,
            lastError: "SERVER_BUSY: query_limit",
        });

        await speedUp(state);
        await toNextTry(slow);
        expect((await worker.processDue()).applied).toBe(1);
        expect(kind.ended).toEqual([]);
    });

    it("is logged once, on any of two servers, when it keeps running past the limit for minutes", async () => {
        const [baseId] = await insertBases(state, 1);
        const pass = virtualTime();
        const slow = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => runsLong(slow, arrival.id, pass, 1_000),
        });
        const servers = [0, 1].map(() => startWorker(state, [kind]));
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        slow.add(id);
        const firstFailure = addMilliseconds(state.now, 1_000);

        const stuck: Array<Date> = [];
        for (
            let turn = 0;
            state.now.getTime() - firstFailure.getTime() < 3 * STUCK_AFTER_MS;
            turn++
        ) {
            const result = await servers[turn % 2].processDue();
            for (const failure of result.failures) {
                expect(failure).toMatchObject({ timedOut: true, counted: false });
                if (failure.stuck) {
                    expect(failure.failingSince).toEqual(firstFailure);
                    stuck.push(state.now);
                }
            }
            pass(LONGEST_RETRY_MS);
        }

        expect(stuck).toHaveLength(1);
        expect(stuck[0].getTime() - firstFailure.getTime()).toBeGreaterThanOrEqual(STUCK_AFTER_MS);
        expect(stuck[0].getTime() - firstFailure.getTime()).toBeLessThan(
            STUCK_AFTER_MS + 2 * LONGEST_RETRY_MS
        );
        expect(await listed(state, id)).toMatchObject({ tries: 0 });
    });

    it("ends none while the database is slow for ten minutes, and applies all once it is quick", async () => {
        const baseIds = await insertBases(state, 4);
        // Three arrivals of one kind, which pause it, and one of another.
        const [first, second] = [testKind(), testKind({ kind: "other" })];
        const worker = startWorker(state, [first, second], { limits });
        const ids = [
            await add(state, { dueAt: after(1), baseIds: [baseIds[0]] }),
            await add(state, { dueAt: after(1), baseIds: [baseIds[1]] }),
            await add(state, { dueAt: after(1), baseIds: [baseIds[2]] }),
            await add(state, { kind: "other", dueAt: after(1), baseIds: [baseIds[3]] }),
        ];
        await slowDown(state, ids);
        const slowUntil = addMilliseconds(state.now, 10 * 60_000);

        let paused = false;
        while (state.now < slowUntil) {
            const pass = await worker.processDue();
            expect(pass.ended).toEqual([]);
            paused ||= pass.paused.length > 0;
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS);
        }
        expect(paused).toBe(true);
        expect(await triesOf(ids)).toEqual([0, 0, 0, 0]);

        await speedUp(state);
        // Within their 30 seconds: a time limit never lets an arrival rest.
        state.now = addMilliseconds(state.now, LONGEST_RETRY_MS);
        expect((await worker.processDue()).applied).toBe(4);
        expect([...first.ended, ...second.ended]).toEqual([]);
        expect(await waitingIds(state)).toEqual([]);
    });
});

describe("a kind whose arrivals fail", () => {
    it("is paused when three arrivals of it fail, each on another server, lets each rest about 5 minutes once it failed 6 times, and runs them all once it works", async () => {
        const baseIds = await insertBases(state, 3);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const servers = baseIds.map(() => startWorker(state, [kind]));
        const ids: Array<string> = [];
        // Each one is added and first fails on a server of its own.
        for (const [index, baseId] of baseIds.entries()) {
            const id = await add(state, { dueAt: state.now, baseIds: [baseId] });
            broken.add(id);
            ids.push(id);
            expect((await servers[index].processDue()).failures).toMatchObject([
                { arrival: { id } },
            ]);
        }

        // They back off as ever, until its kind has failed each as often as it may: then each
        // rests, as long as its id says.
        await untilResting(() => servers[0].processDue(), ids);
        const rests = await Promise.all(
            ids.map(async (id) => {
                const row = (await listed(state, id))!;
                return row.retryAt!.getTime() - row.failedAt!.getTime();
            })
        );
        expect(rests).toEqual(ids.map(restingRetryMs));
        for (const rest of rests) {
            expect(Math.abs(rest - RESTING_RETRY_MS)).toBeLessThanOrEqual(RESTING_SPREAD_MS / 2);
        }

        // An hour more: each server tries those whose rest is over, and ends none.
        const restsStarted = state.now;
        let failures = 0;
        for (let pass = 0; state.now.getTime() - restsStarted.getTime() < 60 * 60_000; pass++) {
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS);
            const result = await servers[pass % servers.length].processDue();
            expect(result.ended).toEqual([]);
            failures += result.failures.length;
        }
        expect(failures).toBeGreaterThanOrEqual(3 * 9);
        expect(failures).toBeLessThanOrEqual(3 * 14);
        for (const tries of await triesOf(ids)) {
            expect(tries).toBeLessThan(MAX_TRIES);
        }

        // Fixed: the first whose rest is over is applied, and wakes the others in the same pass.
        broken.clear();
        const fixedAt = state.now;
        const [first] = await byNextTry(ids);
        state.now = (await listed(state, first))!.retryAt!;
        const pass = await servers[1].processDue();
        expect(pass.applied).toBe(3);
        expect(pass.woken).toEqual([{ kind: "test", count: 2, why: "applied" }]);
        expect(state.now.getTime() - fixedAt.getTime()).toBeLessThanOrEqual(
            RESTING_RETRY_MS + RESTING_SPREAD_MS / 2
        );
        expect(kind.ended).toEqual([]);
        expect(await waitingIds(state)).toEqual([]);
    });

    it("ends none of its arrivals while old and new servers run side by side after a fix", async () => {
        const baseIds = await insertBases(state, 3);
        const broken = new Set<string>();
        // The same kind before the fix, which fails every arrival, and after it.
        const old = startWorker(state, [failingKind(broken)]);
        const fixed = testKind();
        const fixedWorker = startWorker(state, [fixed], { lockWaitMs: 100 });
        const ids: Array<string> = [];
        for (const baseId of baseIds) {
            ids.push(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        ids.forEach((id) => broken.add(id));
        await untilResting(() => old.processDue(), ids);
        const tries = await triesOf(ids);

        // A fixed server applies the first whose rest is over, and wakes the others, whose bases
        // a player's action holds meanwhile.
        const [first] = await byNextTry(ids);
        const others = ids.filter((id) => id !== first);
        state.now = (await listed(state, first))!.retryAt!;
        const appliedFirst = await transaction(state, async ({ bases }) => {
            await bases.lockByIds(baseIds.filter((_, index) => ids[index] !== first));
            return fixedWorker.processDue();
        });
        expect(appliedFirst.applied).toBe(1);
        expect(appliedFirst.woken).toEqual([{ kind: "test", count: 2, why: "applied" }]);

        // The old server tries them first: they fail, and rest again; their failures count for
        // nothing while the pause holds.
        const oldPass = await old.processDue();
        expect(oldPass.failures.map(({ arrival }) => arrival.id).toSorted()).toEqual(
            others.toSorted()
        );
        expect(oldPass.failures.every((failure) => failure.resting && !failure.counted)).toBe(true);
        expect(await triesOf(others)).toEqual(others.map((id) => tries[ids.indexOf(id)]));

        // Each is applied when its rest is over, by the fixed server, within about 5 minutes.
        const failedAgainAt = state.now;
        while (fixed.applied.length < 3) {
            state.now = addMilliseconds(state.now, 1_000);
            expect((await fixedWorker.processDue()).ended).toEqual([]);
            expect(state.now.getTime() - failedAgainAt.getTime()).toBeLessThanOrEqual(
                RESTING_RETRY_MS + RESTING_SPREAD_MS / 2 + 1_000
            );
        }
        expect(await endedArrivals(state)).toEqual([]);
    });

    it("tries those that failed after the others, a slice at a time, so 1,500 resting ones hold up neither another kind nor its own healthy ones", async () => {
        const baseIds = await insertBases(state, 3);
        const order: Array<string> = [];
        let tried = 0;
        let late = "";
        let resting = new Set<string>();
        const broken = testKind({
            beforeApply: async ({ arrival }) => {
                if (!resting.has(arrival.id)) {
                    order.push(arrival.id);
                    return;
                }
                tried += 1;
                order.push("failed");
                if (tried === 1) {
                    // One that never failed comes due while they are tried.
                    late = await add(state, { dueAt: state.now, baseIds: [baseIds[2]] });
                }
                throw new Error("broken");
            },
        });
        const healthy = testKind({ kind: "other" });
        const worker = startWorker(state, [broken, healthy]);
        // Paused already, each resting and due for its next try, before the healthy ones.
        resting = new Set(await insertResting(1_500, { retryAt: state.now }));
        const other = await add(state, {
            kind: "other",
            dueAt: after(2_000),
            baseIds: [baseIds[0]],
        });
        const own = await add(state, { dueAt: after(2_000), baseIds: [baseIds[1]] });

        const pass = await worker.processDue();

        expect(healthy.applied).toEqual([other]);
        expect(broken.applied).toEqual([own, late]);
        expect(pass.ended).toEqual([]);
        // The two that never failed first, then a slice of the failed ones; the late one after
        // the slice it came due in.
        expect(order.slice(0, 1)).toEqual([own]);
        const lateAt = order.indexOf(late);
        expect(lateAt - order.indexOf("failed")).toBeLessThanOrEqual(RETRY_SLICE_TRIES);
        // Then slice after slice, as long as their share of the time lasts: its next pass goes on.
        expect(tried).toBeGreaterThanOrEqual(1);
        expect(tried).toBeLessThan(1_000);
    });

    it("tries those that failed for at most a slice of time between the others", async () => {
        const baseIds = await insertBases(state, 2);
        const order: Array<string> = [];
        let tried = 0;
        let late = "";
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                if (arrival.id === late) {
                    order.push("late");
                    return;
                }
                tried += 1;
                order.push("failed");
                if (tried === 1) {
                    late = await add(state, { dueAt: state.now, baseIds: [baseIds[0]] });
                }
                // A slow failure: a slice holds a few of them.
                await new Promise((resolve) => setTimeout(resolve, 100));
                throw new Error("broken");
            },
        });
        const worker = startWorker(state, [kind]);
        await insertResting(40, { retryAt: state.now });

        await worker.processDue();

        const before = order.indexOf("late");
        expect(before).toBeGreaterThan(0);
        expect(before).toBeLessThanOrEqual(Math.ceil(RETRY_SLICE_MS / 100) + 1);
    });

    it("gives those that failed at most a quarter of a pass while others keep coming, and never none", async () => {
        const baseIds = await insertBases(state, 300);
        const order: Array<"fresh" | "failed"> = [];
        let resting = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                order.push(resting.has(arrival.id) ? "failed" : "fresh");
                if (resting.has(arrival.id)) {
                    throw new Error("broken");
                }
                // So that a slice, however long its tries take here, doesn't use up the next one's
                // time: each batch is followed by one.
                state.now = addMilliseconds(state.now, 1_000);
            },
        });
        const worker = startWorker(state, [kind]);
        resting = new Set(await insertResting(200, { retryAt: state.now }));
        // A backlog of 300 that never failed, each of a base of its own.
        for (const baseId of baseIds) {
            await add(state, { dueAt: after(1), baseIds: [baseId] });
        }

        await worker.processDue();

        // While the backlog lasts: after each batch, a slice of a third of it at most. A batch is
        // 100, or fewer on a slow machine, as it also ends after 2 seconds.
        const backlog = order.slice(0, order.lastIndexOf("fresh") + 1);
        const slices: Array<{ after: number; tries: number }> = [];
        let batch = 0;
        for (const [index, what] of backlog.entries()) {
            if (what === "fresh") {
                batch += 1;
                continue;
            }
            if (backlog[index - 1] !== "failed") {
                slices.push({ after: batch, tries: 0 });
                batch = 0;
            }
            slices.at(-1)!.tries += 1;
        }
        expect(slices.length).toBeGreaterThanOrEqual(2);
        for (const slice of slices) {
            expect(slice.after).toBeLessThanOrEqual(100);
            expect(slice.tries).toBeLessThanOrEqual(
                Math.max(1, Math.min(RETRY_SLICE_TRIES, Math.floor(slice.after / 3)))
            );
        }
        expect(backlog.filter((what) => what === "fresh")).toHaveLength(300);
    }, 180_000);

    it("applies a paused kind's healthy arrivals while its oldest stays broken, and ends that one only after its pause", async () => {
        const baseIds = await insertBases(state, 4);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind]);
        const ids: Array<string> = [];
        for (const [index, baseId] of baseIds.entries()) {
            ids.push(await add(state, { dueAt: after(1 + index), baseIds: [baseId] }));
        }
        ids.forEach((id) => broken.add(id));
        expect((await worker.processDue()).paused).toMatchObject([{ kind: "test" }]);

        // A fix leaves only the oldest broken, by its own data.
        broken.delete(ids[1]);
        broken.delete(ids[2]);
        broken.delete(ids[3]);
        const fixedAt = state.now;
        while (kind.applied.length < 3) {
            state.now = addMilliseconds(state.now, 1_000);
            expect((await worker.processDue()).ended).toEqual([]);
        }
        expect(state.now.getTime() - fixedAt.getTime()).toBeLessThanOrEqual(5_000);
        expect(kind.applied.toSorted()).toEqual(ids.slice(1).toSorted());

        // The broken one is ended only once the pause no longer holds, after tries that counted:
        // its failures during the pause were its kind's fault, not its own.
        const heldUntil = await pausedUntil();
        let pass = await worker.processDue();
        while (pass.ended.length === 0) {
            expect(state.now.getTime()).toBeLessThan(heldUntil.getTime() + 2 * LONGEST_RETRY_MS);
            state.now = addMilliseconds(state.now, 1_000);
            pass = await worker.processDue();
        }
        expect(state.now.getTime()).toBeGreaterThan(heldUntil.getTime());
        expect(pass.failures).toMatchObject([{ arrival: { id: ids[0] }, endsNext: true }]);
        expect(kind.ended).toEqual([ids[0]]);
    });

    it("wakes the others resting when one of them is applied, but one that another server holds, which rests on", async () => {
        const baseIds = await insertBases(state, 4);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind]);
        const ids: Array<string> = [];
        for (const baseId of baseIds) {
            ids.push(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        ids.forEach((id) => broken.add(id));
        await untilResting(() => worker.processDue(), ids);
        const [first, held, ...rest] = await byNextTry(ids);
        const heldRest = (await listed(state, held))!.retryAt!;

        // Fixed. Another server holds one of them, as when it is being tried or recalled.
        broken.clear();
        state.now = (await listed(state, first))!.retryAt!;
        const pass = await transaction(state, async ({ arrivals }) => {
            await arrivals.lockById(held);
            return worker.processDue();
        });

        expect(pass.woken).toEqual([{ kind: "test", count: 2, why: "applied" }]);
        expect(kind.applied.toSorted()).toEqual([first, ...rest].toSorted());
        expect((await listed(state, held))!.retryAt).toEqual(heldRest);
        // It is applied at the end of its rest.
        state.now = heldRest;
        expect((await worker.processDue()).applied).toBe(1);
    });

    it("applies every healthy arrival of a kind that has three arrivals broken for good, and tries those rarely", async () => {
        const baseIds = await insertBases(state, 13);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind]);
        for (const baseId of baseIds.slice(0, 3)) {
            broken.add(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        const others = baseIds.slice(3);

        // Half an hour, with a healthy arrival due every 10 seconds on other bases.
        const healthy: Array<string> = [];
        let failures = 0;
        for (let step = 0; step < 180; step++) {
            healthy.push(
                await add(state, { dueAt: state.now, baseIds: [others[step % others.length]] })
            );
            const pass = await worker.processDue();
            expect(pass.ended).toEqual([]);
            expect(pass.woken).toEqual([]);
            failures += pass.failures.length;
            state.now = addMilliseconds(state.now, 10_000);
        }

        expect(kind.applied).toEqual(healthy);
        expect(await waitingIds(state)).toEqual([...broken].toSorted());
        // Their first MAX_TRIES tries by their own backoff, as for any arrival, then one every
        // 5 minutes or so.
        const restMs = RESTING_RETRY_MS - RESTING_SPREAD_MS / 2;
        expect(failures).toBeLessThanOrEqual(3 * (MAX_TRIES + Math.ceil((180 * 10_000) / restMs)));
    });

    it("applies a healthy arrival that failed once within seconds, while broken ones keep coming and keep its kind paused", async () => {
        const baseIds = await insertBases(state, 40);
        const pass = virtualTime();
        const broken = new Set<string>();
        const once = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                pass(20);
                if (broken.has(arrival.id) || once.delete(arrival.id)) {
                    throw new Error("broken");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        const bases = [...baseIds];
        const brokenOnNewBase = async () =>
            broken.add(await add(state, { dueAt: state.now, baseIds: [bases.shift()!] }));
        for (let index = 0; index < 3; index++) {
            await brokenOnNewBase();
        }
        expect((await worker.processDue()).paused).toMatchObject([{ kind: "test" }]);

        // Ten minutes of a pass every 5 seconds, with a broken arrival due every 20 seconds on a
        // base of its own, and halfway through a healthy one that fails once.
        let healthy: { id: string; dueAt: Date; appliedAt: Date | null } | null = null;
        let failures = 0;
        const startedAt = state.now;
        for (let step = 1; step <= 120; step++) {
            pass(startedAt.getTime() + step * 5_000 - state.now.getTime());
            const passAt = state.now;
            if (step % 4 === 0) {
                await brokenOnNewBase();
            }
            if (step === 60) {
                const id = await add(state, { dueAt: state.now, baseIds: [bases.shift()!] });
                once.add(id);
                healthy = { id, dueAt: state.now, appliedAt: null };
            }
            const result = await worker.processDue();
            expect(result.ended).toEqual([]);
            failures += result.failures.length;
            if (healthy && healthy.appliedAt === null && kind.applied.includes(healthy.id)) {
                healthy.appliedAt = passAt;
            }
        }

        expect(healthy?.appliedAt).not.toBeNull();
        expect(healthy!.appliedAt!.getTime() - healthy!.dueAt.getTime()).toBeLessThanOrEqual(
            10_000
        );
        expect(kind.applied).toEqual([healthy!.id]);
        expect(kind.ended).toEqual([]);
        // The broken ones: their first tries, then a try every 5 minutes or so.
        expect(failures).toBeLessThanOrEqual(broken.size * (MAX_TRIES + 3));
        // Paused all along.
        expect((await pausedUntil()).getTime()).toBeGreaterThan(state.now.getTime());
    });

    it("applies a backlog and what comes due after it on time, when one in twenty fails once", async () => {
        const baseIds = await insertBases(state, 30);
        const once = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                if (once.delete(arrival.id)) {
                    throw new Error("failed once");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        // A backlog of 150 due over the last 150 seconds, then one due every second for 2 minutes.
        state.now = after(10 * 60_000);
        const dueAt = new Map<string, Date>();
        let added = 0;
        const addOne = async (at: Date) => {
            const id = await add(state, { dueAt: at, baseIds: [baseIds[added % baseIds.length]] });
            if (added % 20 === 7) {
                once.add(id);
            }
            added += 1;
            dueAt.set(id, at);
        };
        for (let second = 150; second > 0; second--) {
            await addOne(addMilliseconds(state.now, -second * 1_000));
        }

        const appliedAt = new Map<string, Date>();
        const note = () => {
            for (const id of kind.applied) {
                if (!appliedAt.has(id)) {
                    appliedAt.set(id, state.now);
                }
            }
        };
        const startedAt = state.now;
        let backlogApplied: Date | null = null;
        for (let second = 0; second < 120; second++) {
            await addOne(state.now);
            const pass = await worker.processDue();
            expect(pass.ended).toEqual([]);
            note();
            if (backlogApplied === null && appliedAt.size >= 150) {
                backlogApplied = state.now;
            }
            state.now = addMilliseconds(state.now, 1_000);
        }
        // A last pass, for what failed in the last second.
        await worker.processDue();
        note();

        expect(once.size).toBe(0);
        expect(appliedAt.size).toBe(added);
        // Without failures, the first pass applies the backlog: a failure costs a second or so.
        expect(backlogApplied!.getTime() - startedAt.getTime()).toBeLessThanOrEqual(5_000);
        // Those due after the backlog: on time, or a second or two late if they failed.
        const delays = [...dueAt]
            .slice(150)
            .map(([id, at]) => appliedAt.get(id)!.getTime() - at.getTime());
        expect(Math.max(...delays)).toBeLessThanOrEqual(3_000);
        expect(kind.ended).toEqual([]);
    });

    it("finds an arrival that never failed among the due ones, however many of its kind fail and rest before it", async () => {
        const [baseId] = await insertBases(state, 1);
        await insertResting(1_500, { retryAt: state.now });
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

        const query = { now: state.now, kinds: ["test"], skipIds: [], limit: 10 };

        const due = await transaction(state, ({ arrivals }) => arrivals.due(query));
        expect(due.map((arrival) => arrival.id)).toEqual([id]);
        const retries = await transaction(state, ({ arrivals }) => arrivals.dueRetries(query));
        expect(retries).toHaveLength(10);
        expect(retries.every(({ failure }) => failure?.group === "often")).toBe(true);
    });

    it("applies a healthy arrival that fails twice within seconds, while broken ones keep coming and keep its kind paused", async () => {
        const baseIds = await insertBases(state, 60);
        const pass = virtualTime();
        const broken = new Set<string>();
        const failing = new Map<string, number>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                pass(20);
                const left = failing.get(arrival.id) ?? 0;
                if (left > 0) {
                    failing.set(arrival.id, left - 1);
                    throw new Error("failed for a while");
                }
                if (broken.has(arrival.id)) {
                    throw new Error("broken");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        const bases = [...baseIds];
        const brokenOnNewBase = async () =>
            broken.add(await add(state, { dueAt: state.now, baseIds: [bases.shift()!] }));
        for (let index = 0; index < 3; index++) {
            await brokenOnNewBase();
        }
        expect((await worker.processDue()).paused).toMatchObject([{ kind: "test" }]);

        // Fifteen minutes of a pass every 5 seconds, with a broken arrival due every 20 seconds
        // on a base of its own, and at ten minutes a healthy one that fails twice.
        let healthy: { id: string; dueAt: Date; appliedAt: Date | null } | null = null;
        const startedAt = state.now;
        for (let step = 1; step <= 180; step++) {
            pass(startedAt.getTime() + step * 5_000 - state.now.getTime());
            const passAt = state.now;
            if (step % 4 === 0) {
                await brokenOnNewBase();
            }
            if (step === 120) {
                const id = await add(state, { dueAt: state.now, baseIds: [bases.shift()!] });
                failing.set(id, 2);
                healthy = { id, dueAt: state.now, appliedAt: null };
            }
            expect((await worker.processDue()).ended).toEqual([]);
            if (healthy && healthy.appliedAt === null && kind.applied.includes(healthy.id)) {
                healthy.appliedAt = passAt;
            }
        }

        // Its own backoff: tried again after 1 and 2 seconds, at the next passes.
        expect(healthy!.appliedAt!.getTime() - healthy!.dueAt.getTime()).toBeLessThanOrEqual(
            10_000
        );
        expect(kind.applied).toEqual([healthy!.id]);
    });

    for (const waiting of [40, 300]) {
        it(`applies all ${waiting} resting arrivals within about 5 minutes of a fix, also one that fails once more on the way and one that runs past a time limit`, async () => {
            const baseIds = await insertBases(state, waiting);
            const failsOnce = new Set<string>();
            const kind = testKind({
                beforeApply: ({ arrival }) => {
                    if (failsOnce.delete(arrival.id)) {
                        // As on a server that still has the old code.
                        throw new Error("broken");
                    }
                },
            });
            const worker = startWorker(state, [kind], { limits: { queryMs: 300 } });
            // Their rests end over the next 5 minutes, as they would after failing at any time.
            const ids = await insertResting(waiting, {
                baseIds,
                retryAt: state.now,
                spreadMs: RESTING_RETRY_MS,
            });
            const [first, ...others] = await byNextTry(ids);
            const [failing, timingOut] = [others[0], others[1]];
            failsOnce.add(failing);
            await slowDown(state, [timingOut]);

            const fixedAt = state.now;
            const appliedAt = new Map<string, number>();
            let failedAt: number | null = null;
            while (appliedAt.size < waiting) {
                expect(state.now.getTime() - fixedAt.getTime()).toBeLessThanOrEqual(12 * 60_000);
                const pass = await worker.processDue();
                expect(pass.ended).toEqual([]);
                for (const { arrival, timedOut } of pass.failures) {
                    if (arrival.id === failing) {
                        failedAt = state.now.getTime();
                    }
                    if (timedOut) {
                        await speedUp(state);
                    }
                }
                // Gone from the list: the kind notes it also when its save runs too long.
                const left = new Set(await waitingIds(state));
                for (const id of ids) {
                    if (!left.has(id) && !appliedAt.has(id)) {
                        appliedAt.set(id, state.now.getTime() - fixedAt.getTime());
                    }
                }
                state.now = addMilliseconds(state.now, 1_000);
            }

            // The first at the end of its rest, which wakes all but those two: within seconds.
            const firstAt = appliedAt.get(first)!;
            const wokenTimes = [...appliedAt]
                .filter(([id]) => id !== failing && id !== timingOut)
                .map(([, at]) => at);
            expect(Math.max(...wokenTimes) - firstAt).toBeLessThanOrEqual(5_000);
            // The one that runs past a time limit within its 30 seconds, and the one that failed
            // once more after one more rest.
            expect(appliedAt.get(timingOut)! - firstAt).toBeLessThanOrEqual(
                LONGEST_RETRY_MS + 1_000
            );
            expect(failedAt! - fixedAt.getTime() - firstAt).toBeLessThanOrEqual(5_000);
            expect(appliedAt.get(failing)! - firstAt).toBeLessThanOrEqual(
                RESTING_RETRY_MS + RESTING_SPREAD_MS / 2 + 1_000
            );
            expect(kind.ended).toEqual([]);
        }, 180_000);
    }

    it("applies a healthy arrival of a paused kind within 30 seconds of the database being quick, however often it ran past a time limit", async () => {
        const baseIds = await insertBases(state, 40);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind], { limits: { queryMs: 300 } });
        const bases = [...baseIds];
        const brokenOnNewBase = async () =>
            broken.add(await add(state, { dueAt: state.now, baseIds: [bases.shift()!] }));
        for (let index = 0; index < 3; index++) {
            await brokenOnNewBase();
        }
        expect((await worker.processDue()).paused).toMatchObject([{ kind: "test" }]);
        const slow = await add(state, { dueAt: state.now, baseIds: [bases.shift()!] });
        await slowDown(state, [slow]);

        // Ten minutes of a pass every 5 seconds, a broken arrival every 20 seconds, and the
        // database slow for the healthy one's work for the first 3 minutes.
        let quickAt: Date | null = null;
        let appliedAt: Date | null = null;
        let timeLimits = 0;
        for (let step = 1; step <= 120 && appliedAt === null; step++) {
            state.now = addMilliseconds(state.now, 5_000);
            if (step % 4 === 0) {
                await brokenOnNewBase();
            }
            if (step === 36) {
                await speedUp(state);
                quickAt = state.now;
            }
            const pass = await worker.processDue();
            timeLimits += pass.failures.filter(({ timedOut }) => timedOut).length;
            // Gone from the list: its kind notes it as applied also when its save runs too long.
            if ((await listed(state, slow)) === null) {
                appliedAt = state.now;
            }
        }

        expect(timeLimits).toBeGreaterThan(MAX_TRIES);
        expect(appliedAt!.getTime() - quickAt!.getTime()).toBeLessThanOrEqual(
            LONGEST_RETRY_MS + 5_000
        );
    });

    it("notes failures of an arrival whose counts are at the largest integer, and goes on", async () => {
        const [baseId, otherId] = await insertBases(state, 2);
        const kind = failingKind(new Set());
        const worker = startWorker(state, [kind], { limits: { queryMs: 300 } });
        const [atEdge] = await insertResting(1, { baseIds: [baseId], retryAt: state.now });
        await state.database.execute(
            `update arrivals set tries = 2147483647, failures = 2147483647 where id = '${atEdge}'`
        );
        const broken = testKind({
            beforeApply: ({ arrival }) => {
                if (arrival.id === atEdge) {
                    throw new Error("broken");
                }
            },
        });
        const next = await add(state, { dueAt: after(1), baseIds: [otherId] });
        const servers = [startWorker(state, [broken]), startWorker(state, [broken])];

        // Its kind fails it, then it runs past a time limit: neither count grows past the edge.
        const failed = await servers[0].processDue();
        expect(failed.failures).toMatchObject([{ arrival: { id: atEdge }, resting: true }]);
        expect(await listed(state, atEdge)).toMatchObject({
            tries: 2147483647,
            failures: 2147483647,
        });
        await slowDown(state, [atEdge]);
        state.now = (await listed(state, atEdge))!.retryAt!;
        expect((await worker.processDue()).failures).toMatchObject([{ timedOut: true }]);
        expect(await listed(state, atEdge)).toMatchObject({ failures: 2147483647 });
        // Every server goes on with the others.
        expect(broken.applied).toEqual([next]);
        expect((await servers[1].processDue()).failures).toEqual([]);
    });

    it("wakes the resting arrivals of a kind once its pause runs out, and ends those still broken after tries that count", async () => {
        const baseIds = await insertBases(state, 3);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind]);
        const ids: Array<string> = [];
        for (const baseId of baseIds) {
            ids.push(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        ids.forEach((id) => broken.add(id));
        await untilResting(() => worker.processDue(), ids);

        // One of them is fixed: the two left fail on, which no longer holds the pause.
        const [first, ...others] = await byNextTry(ids);
        broken.delete(first);
        state.now = (await listed(state, first))!.retryAt!;
        expect((await worker.processDue()).applied).toBe(1);
        const heldUntil = await pausedUntil();

        const endedAt = new Map<string, Date>();
        let woken: Date | null = null;
        while (endedAt.size < 2) {
            expect(state.now.getTime()).toBeLessThan(heldUntil.getTime() + 2 * LONGEST_RETRY_MS);
            state.now = addMilliseconds(state.now, 1_000);
            const pass = await worker.processDue();
            if (pass.woken.some(({ why }) => why === "pauseEnded")) {
                woken = state.now;
            }
            for (const arrival of pass.ended) {
                endedAt.set(arrival.id, state.now);
            }
        }

        expect(woken!.getTime()).toBeGreaterThanOrEqual(heldUntil.getTime());
        expect([...endedAt.keys()].toSorted()).toEqual(others.toSorted());
        for (const at of endedAt.values()) {
            // Counted tries after it, up to 6 in all: at most one counted before the pause, so at
            // least 2 + 4 + 8 + 16 seconds from the first after it to the last.
            expect(at.getTime() - heldUntil.getTime()).toBeGreaterThanOrEqual(30_000);
        }
        expect(await endedArrivals(state)).toMatchObject(
            others.map(() => ({ how: "failed", tries: MAX_TRIES }))
        );
    });

    it("wakes its resting arrivals as soon as it works again after a short outage, and the arrivals behind them follow", async () => {
        const baseIds = await insertBases(state, 4);
        const outageFrom = state.now;
        const worksAt = addMilliseconds(outageFrom, 60_000);
        const kind = testKind({
            beforeApply: () => {
                if (state.now < worksAt) {
                    throw new Error("broken for a minute");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        // Three that fail from the start and come to rest, and one behind the first of them.
        const ids: Array<string> = [];
        for (const baseId of baseIds.slice(0, 3)) {
            ids.push(await add(state, { dueAt: outageFrom, baseIds: [baseId] }));
        }
        ids.push(
            await add(state, { dueAt: addMilliseconds(outageFrom, 40_000), baseIds: [baseIds[0]] })
        );

        // A pass a second; at 30 seconds one more comes due, which backs off as ever.
        const appliedAt = new Map<string, number>();
        let late = "";
        for (let second = 0; appliedAt.size < 5 && second <= 330; second++) {
            state.now = addMilliseconds(outageFrom, second * 1_000);
            if (second === 30) {
                late = await add(state, { dueAt: state.now, baseIds: [baseIds[3]] });
                ids.push(late);
            }
            await worker.processDue();
            for (const id of kind.applied) {
                if (!appliedAt.has(id)) {
                    appliedAt.set(id, second * 1_000);
                }
            }
        }

        // The late one at its next try after the kind works again; the others with it.
        const lateAt = appliedAt.get(late)!;
        expect(lateAt).toBeGreaterThanOrEqual(60_000);
        expect(lateAt).toBeLessThanOrEqual(60_000 + 16_000);
        for (const id of ids) {
            expect(appliedAt.get(id)! - lateAt, id).toBeLessThanOrEqual(1_000);
        }
        expect(kind.ended).toEqual([]);
    });

    it("wakes the broken ones at most every 30 seconds while some of its arrivals work and many are broken", async () => {
        const baseIds = await insertBases(state, 70);
        let resting = new Set<string>();
        const once = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                if (resting.has(arrival.id) || once.delete(arrival.id)) {
                    throw new Error("broken");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        resting = new Set(
            await insertResting(100, { retryAt: addMilliseconds(state.now, RESTING_RETRY_MS) })
        );

        // Five minutes of a pass every 5 seconds, each with one more that fails once and then
        // works: each of those shows the paused kind working.
        let wakes = 0;
        let brokenTries = 0;
        const started = state.now;
        for (let step = 0; step < 60; step++) {
            once.add(await add(state, { dueAt: state.now, baseIds: [baseIds[step % 70]] }));
            const pass = await worker.processDue();
            wakes += pass.woken.length;
            brokenTries += pass.failures.filter(({ arrival }) => resting.has(arrival.id)).length;
            state.now = addMilliseconds(state.now, 5_000);
        }

        const minutes = (state.now.getTime() - started.getTime()) / 60_000;
        expect(wakes).toBeGreaterThanOrEqual(2);
        expect(wakes).toBeLessThanOrEqual(Math.ceil((minutes * 60_000) / WAKE_GAP_MS) + 1);
        // Each wake-up tries them once more, at most: what the limit costs.
        expect(brokenTries).toBeLessThanOrEqual(resting.size * wakes);
        expect(kind.ended).toEqual([]);
    });

    it("gives failing tries that run long at most a quarter of a server's time under a steady stream, and still tries them", async () => {
        const baseIds = await insertBases(state, 303);
        const pass = virtualTime();
        const slow = new Set<string>();
        const appliedAt = new Map<string, number>();
        const kind = testKind({
            beforeApply: ({ arrival }) => runsLong(slow, arrival.id, pass, 5_000),
            afterApply: ({ arrival }) => {
                pass(5);
                appliedAt.set(arrival.id, state.now.getTime() - arrival.dueAt.getTime());
            },
        });
        const worker = startWorker(state, [kind], { passMs: PASS_MS });
        // Three whose work runs past a 5-second limit, each time; each has failed once.
        for (const baseId of baseIds.slice(0, 3)) {
            slow.add(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        while (!(await allFailed(slow))) {
            await worker.processDue();
        }
        pass(1_000);

        // Five healthy arrivals a second on other bases, for 60 seconds.
        const startedAt = state.now.getTime();
        for (const [index, baseId] of baseIds.slice(3).entries()) {
            await add(state, { dueAt: new Date(startedAt + index * 200), baseIds: [baseId] });
        }
        const failures = await passASecond(worker, pass, 60_000);

        // Tried, but each 5-second try only after three times as long for the others.
        const slowTries = failures.filter(({ timedOut }) => timedOut).length;
        expect(slowTries).toBeGreaterThanOrEqual(1);
        expect(slowTries * 5_000).toBeLessThanOrEqual(60_000 / 4 + 5_000);
        expect(quantile([...appliedAt.values()], 0.5)).toBeLessThan(1_500);
    });

    for (const [count, kinds] of [
        [1, ["test"]],
        [2, ["test", "test"]],
        [4, ["test", "other", "third", "fourth"]],
    ] as const) {
        it(`tries the other failed ones on time beside ${count} that always run past a time limit, of ${new Set(kinds).size} kinds`, async () => {
            const baseIds = await insertBases(state, count + 81);
            const pass = virtualTime();
            const slow = new Set<string>();
            const once = new Set<string>();
            const lateMs: Array<number> = [];
            let thrower = "";
            const byName = [...new Set([...kinds, "other", "broken"])].map((kind) =>
                testKind({
                    kind,
                    beforeApply: ({ arrival }) => {
                        runsLong(slow, arrival.id, pass, 10_000);
                        pass(5);
                        if (arrival.id === thrower || once.delete(arrival.id)) {
                            throw new Error("failed");
                        }
                    },
                    afterApply: ({ arrival }) => {
                        lateMs.push(state.now.getTime() - arrival.dueAt.getTime());
                    },
                })
            );
            const worker = startWorker(state, byName, { passMs: PASS_MS });
            for (const [index, kind] of kinds.entries()) {
                slow.add(await add(state, { kind, dueAt: state.now, baseIds: [baseIds[index]] }));
            }
            while (!(await allFailed(slow))) {
                await worker.processDue();
            }

            // One of another kind that always throws, and for 80 seconds one every other second,
            // of a slow one's kind and of another in turn, that fails once and then works.
            const startedAt = state.now;
            thrower = await add(state, {
                kind: "broken",
                dueAt: startedAt,
                baseIds: [baseIds[count]],
            });
            for (let index = 0; index < 40; index++) {
                once.add(
                    await add(state, {
                        kind: index % 2 === 0 ? "test" : "other",
                        dueAt: addMilliseconds(startedAt, index * 2_000),
                        baseIds: [baseIds[count + 1 + index]],
                    })
                );
            }
            const endedAt: Array<Date> = [];
            const failures = await passASecond(worker, pass, 110_000, (result) =>
                endedAt.push(...result.ended.map(() => state.now))
            );

            // A second after they failed, or after one or two of the long tries in progress.
            expect(lateMs).toHaveLength(40);
            expect(quantile(lateMs, 0.5)).toBeLessThanOrEqual(4_000);
            expect(Math.max(...lateMs)).toBeLessThanOrEqual(25_000);
            // However many kinds they are of: a quarter of the time for those that began to in the
            // last minute, and a quarter for the others.
            const longTries = failures.filter(({ timedOut }) => timedOut).length;
            expect(longTries * 10_000).toBeLessThanOrEqual(110_000 / 2 + 10_000);
            // About 30 seconds of its own, and the long tries in between.
            expect(endedAt).toHaveLength(1);
            expect(endedAt[0].getTime() - startedAt.getTime()).toBeLessThanOrEqual(65_000);
        });
    }

    it("tries one that ran past a time limit once soon again, beside others that always do", async () => {
        const baseIds = await insertBases(state, 13);
        const pass = virtualTime();
        const slow = new Set<string>();
        const once = new Set<string>();
        const lateMs: Array<number> = [];
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                runsLong(slow, arrival.id, pass, 10_000);
                runsLong(once, arrival.id, pass, 10_000, () => once.delete(arrival.id));
            },
            afterApply: ({ arrival }) => {
                lateMs.push(state.now.getTime() - arrival.dueAt.getTime());
            },
        });
        const worker = startWorker(state, [kind], { passMs: PASS_MS });
        for (const baseId of baseIds.slice(0, 3)) {
            slow.add(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        // Until each has done so for longer than a slow database makes likely.
        await passASecond(worker, pass, 400_000);

        for (const [index, baseId] of baseIds.slice(3).entries()) {
            once.add(
                await add(state, {
                    dueAt: addMilliseconds(state.now, index * 50_000),
                    baseIds: [baseId],
                })
            );
        }
        await passASecond(worker, pass, 550_000);

        // Its own 10 seconds, a second, and a long try in progress before each of its two.
        expect(lateMs).toHaveLength(10);
        expect(Math.max(...lateMs)).toBeLessThanOrEqual(35_000);
        expect(await waitingIds(state)).toEqual([...slow].toSorted());
    });

    it("tries one that ran past a time limit once before another that has just begun to do so again and again", async () => {
        const [slowId, onceId] = await insertBases(state, 2);
        const pass = virtualTime();
        const slow = new Set<string>();
        const once = new Set<string>();
        const lateMs: Array<number> = [];
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                runsLong(slow, arrival.id, pass, 10_000);
                runsLong(once, arrival.id, pass, 10_000, () => once.delete(arrival.id));
            },
            afterApply: ({ arrival }) => {
                lateMs.push(state.now.getTime() - arrival.dueAt.getTime());
            },
        });
        const worker = startWorker(state, [kind], { passMs: PASS_MS });
        // Its second try has just failed, and is paid back for 30 seconds.
        slow.add(await add(state, { dueAt: state.now, baseIds: [slowId] }));
        await passASecond(worker, pass, 20_000);
        once.add(await add(state, { dueAt: state.now, baseIds: [onceId] }));
        await passASecond(worker, pass, 60_000);

        // Its own 10 seconds, and the rest of the 30: not those of a third long try.
        expect(lateMs).toHaveLength(1);
        expect(lateMs[0]).toBeLessThanOrEqual(35_000);
    });

    it("tries the failed ones of other kinds on time while a kind stays broken under a steady stream", async () => {
        const baseIds = await insertBases(state, 160);
        const pass = virtualTime();
        const broken = new Set<string>();
        const once = new Set<string>();
        const lateMs: Array<number> = [];
        const kinds = ["test", "other"].map((kind) =>
            testKind({
                kind,
                beforeApply: ({ arrival }) => {
                    pass(50);
                    if (broken.has(arrival.id) || once.delete(arrival.id)) {
                        throw new Error("failed");
                    }
                },
                afterApply: ({ arrival }) => {
                    if (arrival.kind === "other") {
                        lateMs.push(state.now.getTime() - arrival.dueAt.getTime());
                    }
                },
            })
        );
        const worker = startWorker(state, kinds, { passMs: PASS_MS });
        // For 40 seconds: three broken a second, whose five tries more are three times what the
        // failed ones of a kind have time for, and one of another kind that fails once.
        const startedAt = state.now;
        for (const [index, baseId] of baseIds.slice(0, 160).entries()) {
            const isBroken = index % 4 !== 3;
            const id = await add(state, {
                kind: isBroken ? "test" : "other",
                dueAt: addMilliseconds(startedAt, index * 250),
                baseIds: [baseId],
            });
            (isBroken ? broken : once).add(id);
        }
        await passASecond(worker, pass, 45_000);

        // Its try after a second, in that pass or the next.
        expect(lateMs).toHaveLength(40);
        expect(Math.max(...lateMs)).toBeLessThanOrEqual(3_000);
    });

    it("tries the failed ones on time beside ten that always run past a time limit, on two servers", async () => {
        const baseIds = await insertBases(state, 30);
        const slow = new Set<string>();
        const once = new Set<string>();
        const appliedAt = new Map<string, number>();
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                if (slow.has(arrival.id)) {
                    await sleep(500);
                    throw new ServerBusy("query_limit", null);
                }
                if (once.delete(arrival.id)) {
                    throw new Error("failed once");
                }
            },
            afterApply: ({ arrival }) => {
                appliedAt.set(arrival.id, Date.now() - arrival.dueAt.getTime());
            },
        });
        const servers = [0, 1].map(() =>
            startWorker(state, [kind], {
                clock: { now: () => new Date() },
                lockWaitMs: 500,
                passMs: PASS_MS,
            })
        );
        for (const baseId of baseIds.slice(0, 10)) {
            slow.add(await add(state, { dueAt: new Date(), baseIds: [baseId] }));
        }
        while (!(await allFailed(slow))) {
            await Promise.all(servers.map((worker) => worker.processDue()));
        }

        const startedAt = Date.now();
        for (const [index, baseId] of baseIds.slice(10).entries()) {
            once.add(
                await add(state, { dueAt: new Date(startedAt + index * 250), baseIds: [baseId] })
            );
        }
        await Promise.all(
            servers.map(async (worker) => {
                while (appliedAt.size < 20 && Date.now() - startedAt < 20_000) {
                    await worker.processDue();
                    await sleep(100);
                }
            })
        );

        // A second after it failed, or after the long try in progress; not after their payback.
        expect(appliedAt.size).toBe(20);
        expect(quantile([...appliedAt.values()], 0.5)).toBeLessThanOrEqual(3_000);
    });

    it("tries the other failed ones on time while the tries of one lose their connection", async () => {
        const baseIds = await insertBases(state, 3);
        const failed = new Set<string>();
        const beforeApply: TestKindOptions["beforeApply"] = async ({ arrival }) => {
            if (!failed.has(arrival.id)) {
                failed.add(arrival.id);
                throw new Error("failed once");
            }
            if (arrival.kind === "test") {
                await terminateSessions(state.database, "state = 'idle in transaction'");
            }
        };
        const other = testKind({ kind: "other", beforeApply });
        const worker = startWorker(state, [testKind({ beforeApply }), other]);
        // It fails a pass before the others, so its next try is due before theirs.
        const lost = await add(state, { dueAt: after(1), baseIds: [baseIds[0]] });
        await worker.processDue();
        state.now = addMilliseconds(state.now, 1);
        for (const baseId of baseIds.slice(1)) {
            await add(state, { kind: "other", dueAt: after(2), baseIds: [baseId] });
        }
        await worker.processDue();
        expect(failed.size).toBe(3);

        // A lost connection ends the pass, and is no failure: each next one meets it again.
        let endedPasses = 0;
        for (let passes = 0; passes < 5; passes++) {
            state.now = addMilliseconds(state.now, 1_000);
            await worker.processDue().catch(() => (endedPasses += 1));
        }

        expect(endedPasses).toBeGreaterThanOrEqual(2);
        expect(other.applied).toHaveLength(2);
        expect(await listed(state, lost)).toMatchObject({ failures: 1 });
    });

    it("gives the failed ones their turn also when each pass ends within a batch of the others", async () => {
        const baseIds = await insertBases(state, 41);
        const pass = virtualTime();
        const order: Array<string> = [];
        let failed = "";
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                order.push(arrival.id);
                pass(PASS_MS);
                if (arrival.id === failed && order.indexOf(failed) === order.length - 1) {
                    throw new Error("failed once");
                }
            },
        });
        const worker = startWorker(state, [kind], { passMs: PASS_MS });
        failed = await add(state, { dueAt: after(1), baseIds: [baseIds[0]] });
        for (const baseId of baseIds.slice(1)) {
            await add(state, { dueAt: after(2), baseIds: [baseId] });
        }

        // Each pass has time for one, and forty others wait besides.
        for (let passes = 0; passes < 5; passes++) {
            await worker.processDue();
        }

        expect(kind.applied).toContain(failed);
        expect(order.lastIndexOf(failed)).toBeLessThanOrEqual(4);
    });

    it("notes no failure of a try whose transaction is gone while another server tries the arrival, without waiting for it", async () => {
        const [baseId] = await insertBases(state, 1);
        // The first server's transaction ends, as at a limit on all of it, and its locks with it;
        // the other gets the base, and holds the arrival's row until the first would note its
        // failure.
        const entered = Promise.withResolvers<void>();
        const gone = Promise.withResolvers<void>();
        const taken = Promise.withResolvers<void>();
        const noted = Promise.withResolvers<void>();
        const slow = testKind({
            beforeApply: async () => {
                entered.resolve();
                await gone.promise;
                throw new ServerBusy("transaction_limit", null);
            },
        });
        const working = testKind({
            beforeApply: async () => {
                taken.resolve();
                await noted.promise;
            },
        });
        const firstUrl = new URL(state.databaseUrl);
        firstUrl.searchParams.set("application_name", "first");
        const first = startWorker({ ...state, databaseUrl: firstUrl.href }, [slow]);
        const second = startWorker(state, [working]);
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

        // The first can note its failure, which takes the kind's pause first, only once the other
        // has the arrival: a freed lock doesn't always go to who waited for it.
        const pausedBefore = `'${after(0).toISOString()}'`;
        await state.database.execute(
            `insert into arrival_pauses values ('test', ${pausedBefore}, ${pausedBefore})`
        );
        const pauseLocked = Promise.withResolvers<void>();
        const holdingPause = transaction(state, async ({ arrivals }) => {
            await arrivals.lockPause("test");
            pauseLocked.resolve();
            await taken.promise;
        });
        await pauseLocked.promise;

        const failing = first.processDue();
        await entered.promise;
        const applying = second.processDue();
        await expectRowLockWaiters(state.database, "bases", 1);
        expect(await terminateSessions(state.database, "application_name = 'first'")).toBe(1);
        gone.resolve();
        await holdingPause;

        const pass = await failing;
        expect(pass.failures).toMatchObject([{ arrival: { id }, timedOut: true }]);
        expect(await listed(state, id)).toMatchObject({ failures: 0, failedAt: null });
        noted.resolve();
        expect((await applying).applied).toBe(1);
        expect(working.applied).toEqual([id]);
        expect(await waitingIds(state)).toEqual([]);
    });

    for (const holders of [20, 60]) {
        it(`tries an arrival at a node again on time while ${holders} bases that hold the node each wait behind it`, async () => {
            const pass = virtualTime();
            const [attacker, ...holderIds] = await insertBases(state, holders + 1);
            const node = { worldId: "00000000-0000-4000-8000-000000000009", pointId: "node:n" };
            const held = holdings();
            holderIds.forEach((baseId) => held.hold(baseId, node));
            const once = new Set<string>();
            const kind = testKind({
                ...held.kind,
                // Finding out what one waits for takes a while, more in all than failing tries may.
                involvedAt: async (baseIds) => {
                    pass(20);
                    return held.kind.involvedAt(baseIds);
                },
                beforeApply: ({ arrival }) => {
                    if (once.delete(arrival.id)) {
                        throw new Error("failed once");
                    }
                },
            });
            const worker = startWorker(state, [kind]);
            const atNode = await add(state, { dueAt: after(1), baseIds: [attacker], point: node });
            once.add(atNode);
            for (const baseId of holderIds) {
                await add(state, { dueAt: after(2), baseIds: [baseId] });
            }

            let seconds = 0;
            for (; kind.applied.length < holders + 1 && seconds < 15; seconds++) {
                await worker.processDue();
                pass(1_000);
            }

            // Its next try is a second after the first; those behind it follow in the same pass.
            expect(kind.applied[0]).toBe(atNode);
            expect(kind.applied).toHaveLength(holders + 1);
            expect(seconds).toBeLessThanOrEqual(3);
        });
    }

    it("applies what ran past a time limit on two servers soon after the database is quick again", async () => {
        const count = 25;
        const baseIds = await insertBases(state, count);
        const kind = testKind();
        const servers = [0, 1].map(() =>
            startWorker(state, [kind], {
                clock: { now: () => new Date() },
                lockWaitMs: 500,
                passMs: PASS_MS,
                limits: { queryMs: 1_000 },
            })
        );
        // Five arrivals a second, and the save of each runs past the limit of a second meanwhile.
        const ids = baseIds.map(() => randomUUID());
        await slowDown(state, ids, 2);
        const stop = new AbortController();
        const loops = servers.map(async (worker) => {
            while (!stop.signal.aborted) {
                await worker.processDue();
                await sleep(100);
            }
        });
        for (const [index, baseId] of baseIds.entries()) {
            await add(state, { id: ids[index], dueAt: new Date(), baseIds: [baseId] });
            await sleep(200);
        }
        await speedUp(state);
        const quickAt = Date.now();
        let appliedAfterMs = Infinity;
        while (Date.now() - quickAt < 30_000 && appliedAfterMs === Infinity) {
            await sleep(50);
            if ((await waitingIds(state)).length === 0) {
                appliedAfterMs = Date.now() - quickAt;
            }
        }
        stop.abort();
        await Promise.all(loops);

        // The try in progress runs to its limit; at most one more is paid back, by 3 seconds, and
        // none waits longer than that for its next try.
        expect(appliedAfterMs).toBeLessThanOrEqual(10_000);
        expect(kind.ended).toEqual([]);
    });

    it("tries brief failures on time under ordinary load on two servers", async () => {
        const baseIds = await insertBases(state, 200);
        const failsUntil = new Map<string, Date>();
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                await sleep(20);
                const until = failsUntil.get(arrival.id);
                if (until && state.now < until) {
                    throw new Error("failed briefly");
                }
            },
        });
        const servers = [startWorker(state, [kind]), startWorker(state, [kind])];

        // Twenty a second, of which one fails for a second and a half.
        const dueAt = new Map<string, number>();
        const lateMs: Array<number> = [];
        for (let second = 0; second < 25; second++) {
            if (second < 15) {
                for (let index = 0; index < 20; index++) {
                    const id = randomUUID();
                    if (index === 0) {
                        failsUntil.set(id, addMilliseconds(state.now, 1_500));
                        dueAt.set(id, state.now.getTime());
                    }
                    const baseId = baseIds[(second * 20 + index) % baseIds.length];
                    await add(state, { id, dueAt: state.now, baseIds: [baseId] });
                }
            }
            await Promise.all(servers.map((worker) => worker.processDue()));
            const left = new Set(await waitingIds(state));
            for (const [id, at] of dueAt) {
                if (!left.has(id)) {
                    lateMs.push(state.now.getTime() - at);
                    dueAt.delete(id);
                }
            }
            state.now = addMilliseconds(state.now, 1_000);
        }

        // Each at its third try, 3 seconds after its first, or a pass or so later.
        expect(lateMs).toHaveLength(15);
        expect(Math.max(...lateMs)).toBeLessThanOrEqual(5_000);
    }, 180_000);

    it("tries a brief failure again at its next try while a steady stream of others keeps the same pass going", async () => {
        const baseIds = await insertBases(state, 61);
        const order: Array<string> = [];
        let brief = "";
        let streamed = 0;
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                order.push(arrival.id);
                if (arrival.id === brief) {
                    if (order.indexOf(brief) === order.length - 1) {
                        throw new Error("failed once");
                    }
                    return;
                }
                // Each takes a tenth of a second, in which the next one comes due.
                state.now = addMilliseconds(state.now, 100);
                streamed += 1;
                if (streamed < 60) {
                    await add(state, { dueAt: state.now, baseIds: [baseIds[1 + streamed]] });
                }
            },
        });
        const worker = startWorker(state, [kind]);
        brief = await add(state, { dueAt: state.now, baseIds: [baseIds[0]] });
        await add(state, { dueAt: state.now, baseIds: [baseIds[1]] });

        const pass = await worker.processDue();

        expect(pass.applied).toBe(61);
        // Tried again after a second, ten of the others later, not once the stream ends.
        expect(order.lastIndexOf(brief)).toBeLessThanOrEqual(15);
    });

    it("tries brief failures of its kind and of another on time while 1,000 broken ones are woken, and those at their share", async () => {
        const baseIds = await insertBases(state, 24);
        const pass = virtualTime();
        const failsUntil = new Map<string, Date>();
        let resting = new Set<string>();
        let restingTries = 0;
        const beforeApply: TestKindOptions["beforeApply"] = ({ arrival }) => {
            if (resting.has(arrival.id)) {
                restingTries += 1;
                pass(20);
                throw new Error("broken");
            }
            const until = failsUntil.get(arrival.id);
            if (until && state.now < until) {
                throw new Error("failed for a second");
            }
        };
        const kinds = [testKind({ beforeApply }), testKind({ kind: "other", beforeApply })];
        const worker = startWorker(state, kinds);
        // As a wake-up leaves them: all due now, and still broken.
        resting = new Set(await insertResting(1_000, { retryAt: state.now }));

        // A pass a second, and every 5 seconds one more of each kind that fails for a second.
        const dueAt = new Map<string, number>();
        const lateMs: Array<number> = [];
        const startedAt = state.now;
        for (let second = 0; second < 60; second++) {
            if (second % 5 === 0) {
                for (const [index, { kind }] of kinds.entries()) {
                    const id = randomUUID();
                    failsUntil.set(id, addMilliseconds(state.now, 1_000));
                    dueAt.set(id, state.now.getTime());
                    const baseId = baseIds[(second / 5) * 2 + index];
                    await add(state, { id, kind, dueAt: state.now, baseIds: [baseId] });
                }
            }
            await worker.processDue();
            const left = new Set(await waitingIds(state));
            for (const [id, at] of dueAt) {
                if (!left.has(id)) {
                    lateMs.push(state.now.getTime() - at);
                    dueAt.delete(id);
                }
            }
            pass(startedAt.getTime() + (second + 1) * 1_000 - state.now.getTime());
        }

        expect(lateMs).toHaveLength(24);
        expect(Math.max(...lateMs)).toBeLessThanOrEqual(4_000);
        // The broken ones aren't left out meanwhile: at least one a pass.
        expect(restingTries).toBeGreaterThanOrEqual(60);
    }, 180_000);

    it("still tries a resting arrival while others that keep running past a time limit are always due before it", async () => {
        const [healthyId, ...slowIds] = await insertBases(state, 13);
        const kind = testKind();
        const worker = startWorker(state, [kind], { limits: { queryMs: 300 } });
        const slow: Array<string> = [];
        for (const baseId of slowIds) {
            slow.push(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        await slowDown(state, slow);
        await worker.processDue();
        const [rests] = await insertResting(1, { baseIds: [healthyId], retryAt: state.now });

        // Time limits never make one rest: each is due again after 30 seconds at most, and one try
        // of theirs is all that a pass has time for.
        let passes = 0;
        for (; passes < 8 && (await listed(state, rests)) !== null; passes++) {
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS + 1_000);
            await worker.processDue();
        }

        expect(await listed(state, rests)).toBeNull();
        expect(passes).toBeLessThanOrEqual(4);
        expect(await waitingIds(state)).toHaveLength(slow.length);
    });

    it("tries a failing arrival of a kind that isn't paused by its own backoff, however many others of its kind recover meanwhile", async () => {
        const baseIds = await insertBases(state, 40);
        const once = new Set<string>();
        let failingUntil: Date | null = null;
        let id = "";
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                if (arrival.id === id) {
                    // Broken for its first 12 seconds, then healthy: its backoff tries it at 0,
                    // 1, 3, 7 and 15 seconds, and a try at each recovery would be six by 12.
                    failingUntil ??= addMilliseconds(state.now, 12_000);
                    if (state.now < failingUntil) {
                        throw new Error("broken for a while");
                    }
                }
                if (once.delete(arrival.id)) {
                    throw new Error("failed once");
                }
            },
        });
        const worker = startWorker(state, [kind]);
        id = await add(state, { dueAt: state.now, baseIds: [baseIds[0]] });

        // A pass a second, and every 3 seconds another arrival of its kind that fails once: never
        // three failing at once. Their recoveries wake nothing, since the kind isn't paused.
        for (let second = 0; second < 60; second++) {
            if (second % 3 === 0) {
                once.add(
                    await add(state, { dueAt: state.now, baseIds: [baseIds[1 + (second % 39)]] })
                );
            }
            const pass = await worker.processDue();
            expect(pass.ended).toEqual([]);
            expect(pass.paused).toEqual([]);
            expect(pass.woken).toEqual([]);
            state.now = addMilliseconds(state.now, 1_000);
        }

        expect(kind.applied).toContain(id);
        expect(await endedArrivals(state)).toEqual([]);
    });

    it("isn't paused by two broken arrivals that two servers try at once, which end", async () => {
        const baseIds = await insertBases(state, 2);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const servers = [startWorker(state, [kind]), startWorker(state, [kind])];
        for (const baseId of baseIds) {
            broken.add(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }

        const ended: Array<string> = [];
        for (let second = 0; second < 120 && ended.length < 2; second++) {
            const passes = await Promise.all(servers.map((worker) => worker.processDue()));
            for (const pass of passes) {
                expect(pass.paused).toEqual([]);
                ended.push(...pass.ended.map((arrival) => arrival.id));
            }
            state.now = addMilliseconds(state.now, 1_000);
        }

        expect(ended.toSorted()).toEqual([...broken].toSorted());
        const { rows } = await state.database.execute("select kind from arrival_pauses");
        expect(rows).toEqual([]);
    });

    it("isn't paused by two broken arrivals, which end", async () => {
        const [first, second, healthy] = await insertBases(state, 3);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const worker = startWorker(state, [kind]);
        const ids = [
            await add(state, { dueAt: after(1), baseIds: [first] }),
            await add(state, { dueAt: after(1), baseIds: [second] }),
        ];
        ids.forEach((id) => broken.add(id));
        await add(state, { dueAt: after(1), baseIds: [healthy] });

        const ended: Array<string> = [];
        for (let turn = 0; turn <= MAX_TRIES && ended.length < 2; turn++) {
            const pass = await worker.processDue();
            expect(pass.paused).toEqual([]);
            ended.push(...pass.ended.map(({ id }) => id));
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS);
        }

        expect(ended.toSorted()).toEqual(ids.toSorted());
        expect(kind.applied).toHaveLength(1);
    });

    it("wakes a kind's resting arrivals at most every 30 seconds, and once when its pause has run out", async () => {
        await insertResting(3, { retryAt: addMilliseconds(state.now, 60_000) });
        const wake = (at: Date, pauseEnded = false) =>
            transaction(state, ({ arrivals }) =>
                arrivals.wake("test", at, {
                    wokenBefore: addMilliseconds(at, -WAKE_GAP_MS),
                    pauseEnded,
                })
            );
        const heldUntil = await pausedUntil();

        expect(await wake(state.now)).toBe(3);
        // Woken already, and the next not before 30 seconds.
        expect(await wake(addMilliseconds(state.now, WAKE_GAP_MS - 1))).toBeNull();
        expect(await wake(addMilliseconds(state.now, WAKE_GAP_MS))).toBe(0);
        // Its pause: not before it ran out, then once.
        expect(await wake(addMilliseconds(heldUntil, -1), true)).toBeNull();
        expect(await transaction(state, ({ arrivals }) => arrivals.endedPauses(heldUntil))).toEqual(
            ["test"]
        );
        expect(await wake(heldUntil, true)).toBe(0);
        expect(
            await transaction(state, ({ arrivals }) =>
                arrivals.endedPauses(addMilliseconds(heldUntil, 60 * 60_000))
            )
        ).toEqual([]);
    });

    it("lets a wake-up wait for no arrival's row and no base, so it can't deadlock with a pass, a player's action or another wake-up", async () => {
        const baseIds = await insertBases(state, 3);
        const ids = await insertResting(3, {
            baseIds,
            retryAt: addMilliseconds(state.now, 60_000),
        });
        const wake = () =>
            transaction(state, ({ arrivals }) =>
                arrivals.wake("test", state.now, {
                    wokenBefore: addMilliseconds(state.now, -1),
                    pauseEnded: false,
                })
            );

        // Another transaction holds all the bases (a player's action) and an arrival's row (a
        // pass trying it, a recall): the wake-up passes over the row and doesn't wait.
        const locked = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const holding = transaction(state, async ({ arrivals, bases }) => {
            await bases.lockByIds(baseIds);
            await arrivals.lockById(ids[0]);
            locked.resolve();
            await released.promise;
        });
        await locked.promise;
        expect(await wake()).toBe(2);
        released.resolve();
        await holding;

        // Two wake-ups at once: one waits for the other's pause, then finds the kind woken.
        state.now = addMilliseconds(state.now, 1);
        const woken = await Promise.all([wake(), wake()]);
        expect(woken).toEqual(expect.arrayContaining([1, null]));
    });
});

it("keeps an arrival whose safe ending fails on the list, holding its base, and tries to end it every 30 seconds", async () => {
    const [baseId] = await insertBases(state, 1);
    let ending = false;
    const kind = testKind({
        beforeApply: () => {
            throw new Error("broken");
        },
        beforeEnd: () => {
            if (!ending) {
                throw new Error("no way home");
            }
        },
    });
    const worker = startWorker(state, [kind]);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
    await failAllButLast(worker, id);

    const { failures } = await worker.processDue();

    expect(failures).toMatchObject([
        { arrival: { id }, tries: MAX_TRIES, endsNext: true },
        {
            arrival: { id },
            tries: MAX_TRIES + 1,
            ending: true,
            retryAt: addMilliseconds(state.now, LONGEST_RETRY_MS),
        },
    ]);
    expect(await listed(state, id)).toMatchObject({ lastError: "ending: Error: no way home" });
    expect(await settledAt(state, baseId)).toEqual(after(0));

    ending = true;
    await toNextTry(id);
    // That try fails once more, then it is ended.
    expect((await worker.processDue()).ended).toMatchObject([{ id }]);
    expect(kind.ended).toEqual([id]);
});

/** Fails whatever is done with arrivals of `baseId` before their locks, until it is mended. */
function failsBeforeLocks(baseId: string) {
    let broken = true;
    const kind = testKind({
        otherBaseIds: async ({ baseIds }) => {
            if (broken && baseIds.includes(baseId)) {
                throw new Error("nobody knows who else");
            }
            return [];
        },
    });
    return { kind, mend: () => (broken = false) };
}

/** What a pass on one server says when it fails the arrival's last try, and then its ending. */
const lastTryAndEnding = (id: string) => [
    { arrival: { id }, tries: MAX_TRIES, ending: false, endsNext: true },
    {
        arrival: { id },
        tries: MAX_TRIES + 1,
        ending: true,
        endsNext: false,
        retryAt: addMilliseconds(state.now, LONGEST_RETRY_MS),
    },
];

describe("an arrival whose tries and endings fail before they hold its row", () => {
    it.each([1, 2])(
        "is over for the pass once its ending failed, and waits, while the others are processed, on %i server(s)",
        async (servers) => {
            const [baseId, otherId] = await insertBases(state, 2);
            const { kind, mend } = failsBeforeLocks(baseId);
            const workers = Array.from({ length: servers }, () => startWorker(state, [kind]));
            const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
            await failAllButLast(workers[0], id);
            const healthy = await add(state, { dueAt: state.now, baseIds: [otherId] });

            // A pass that goes on and on ends here, so that the test says what is wrong.
            const passes = await Promise.all(
                workers.map((worker) => worker.processDue({ signal: AbortSignal.timeout(20_000) }))
            );

            expect(kind.applied).toEqual([healthy]);
            const failures = passes.flatMap((pass) => pass.failures);
            if (servers === 1) {
                expect(failures).toMatchObject(lastTryAndEnding(id));
            }
            // Each server that got there tried it once, and one at most went on to end it.
            expect(failures.filter(({ ending }) => !ending).length).toBeLessThanOrEqual(servers);
            expect(failures.filter(({ ending }) => ending)).toHaveLength(1);
            expect(await listed(state, id)).toMatchObject({
                tries: MAX_TRIES + 1,
                lastError: "ending: Error: nobody knows who else",
                retryAt: addMilliseconds(state.now, LONGEST_RETRY_MS),
            });

            // Not before its wait is over, and then once more.
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS - 1);
            expect((await workers[0].processDue()).failures).toEqual([]);
            state.now = addMilliseconds(state.now, 1);
            expect((await workers[0].processDue()).failures).toHaveLength(2);

            mend();
            await toNextTry(id);
            expect((await workers.at(-1)!.processDue()).applied).toBe(1);
            expect(await waitingIds(state)).toEqual([]);
        }
    );

    it("is ended once only its try still fails", async () => {
        const [baseId] = await insertBases(state, 1);
        let known = false;
        const kind = testKind({
            otherBaseIds: async () => {
                if (!known) {
                    throw new Error("nobody knows who else");
                }
                return [];
            },
            beforeApply: () => {
                throw new Error("broken");
            },
        });
        const worker = startWorker(state, [kind]);
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        await failAllButLast(worker, id);
        expect((await worker.processDue()).failures).toMatchObject(lastTryAndEnding(id));

        known = true;
        await toNextTry(id);
        expect((await worker.processDue()).ended).toMatchObject([{ id }]);

        expect(kind.ended).toEqual([id]);
        expect(await endedArrivals(state)).toMatchObject([
            { id, how: "failed", lastError: "Error: broken" },
        ]);
    });
});

it("runs an arrival held back at a place in the same pass, once what held it back is applied", async () => {
    const [listedId, holderId] = await insertBases(state, 2);
    const node = { worldId: "00000000-0000-4000-8000-000000000009", pointId: "node:n" };
    const held = holdings();
    held.hold(holderId, node);
    const kind = testKind(held.kind);
    const worker = startWorker(state, [kind]);
    // Only the first is found by the search: the second follows it on its base, and the holder's,
    // which the search can't see is held back by the second, comes before it.
    const first = await add(state, { dueAt: after(1), baseIds: [listedId] });
    const atNode = await add(state, { dueAt: after(2), baseIds: [listedId], point: node });
    const holders = await add(state, { dueAt: after(3), baseIds: [holderId] });

    const pass = await worker.processDue();

    expect(pass.applied).toBe(3);
    expect(kind.applied).toEqual([first, atNode, holders]);
});

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "operator" };

/** A server with the admin and maintenance routes, and no arrivals worker. */
async function server(kind: TestKind) {
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: state.clock,
        adminToken: "admin",
        maintenanceToken: "maintenance",
        arrivalKinds: [kind],
    });
    onTestFinished(() => app.close());

    return app;
}

describe("for operators", () => {
    it("lists failing and ended arrivals, a page at a time, and only for the admin token", async () => {
        const [baseId, otherId] = await insertBases(state, 2);
        const broken = new Set<string>();
        const kind = failingKind(broken);
        const app = await server(kind);
        const worker = startWorker(state, [kind]);
        const failing = await add(state, { dueAt: after(1), baseIds: [baseId] });
        broken.add(failing);
        const waiting = Array.from({ length: 60 }, (_, index) => index);
        const later: Array<string> = [];
        for (const index of waiting) {
            later.push(await add(state, { dueAt: after(10 + index), baseIds: [otherId] }));
        }
        state.now = after(5);
        await worker.processDue();

        for (const request of [
            { method: "GET", url: "/admin/arrivals?failed=true" },
            { method: "POST", url: `/admin/arrivals/${failing}/cancel` },
        ] as const) {
            expect((await app.inject(request)).statusCode).toBe(401);
        }
        const failed = await app.inject({ url: "/admin/arrivals?failed=true", headers: ADMIN });
        expect(failed.json()).toMatchObject({
            arrivals: [
                {
                    id: failing,
                    state: "failing",
                    tries: 1,
                    lastError: "Error: broken",
                    retryAt: after(1_005).toISOString(),
                },
            ],
            next: null,
        });

        // Every one on the list, by due time, in pages.
        const seen: Array<string> = [];
        let next: string | null = null;
        do {
            const query = next ? `?after=${encodeURIComponent(next)}` : "";
            const page = await app.inject({ url: `/admin/arrivals${query}`, headers: ADMIN });
            const body = page.json<{ arrivals: Array<{ id: string }>; next: string | null }>();
            expect(body.arrivals.length).toBeLessThanOrEqual(50);
            seen.push(...body.arrivals.map(({ id }) => id));
            next = body.next;
        } while (next);
        expect(seen).toEqual([failing, ...later]);
        // A cursor naming a rank no arrival can have, or a time Postgres can't take, is refused, not
        // an error of the server.
        for (const place of [`${after(0).toISOString()}/99999`, "0000-01-01T00:00:00Z/50"]) {
            const outOfRange = await app.inject({
                url: `/admin/arrivals?after=${place}/${failing}`,
                headers: ADMIN,
            });
            expect(outOfRange.statusCode, place).toBe(400);
        }
    });

    it("shows an arrival that keeps running past a time limit, and since when, and ends it by hand", async () => {
        const [baseId] = await insertBases(state, 1);
        const kind = testKind();
        const app = await server(kind);
        const worker = startWorker(state, [kind], { limits: { queryMs: 300 } });
        const slow = await add(state, { dueAt: after(1), baseIds: [baseId] });
        const next = await add(state, { dueAt: after(2), baseIds: [baseId] });
        await slowDown(state, [slow]);
        const firstFailure = state.now;
        while (state.now.getTime() - firstFailure.getTime() <= STUCK_AFTER_MS) {
            await worker.processDue();
            state.now = addMilliseconds(state.now, LONGEST_RETRY_MS);
        }

        const failed = await app.inject({ url: "/admin/arrivals?failed=true", headers: ADMIN });
        expect(failed.json()).toMatchObject({
            arrivals: [
                {
                    id: slow,
                    state: "failing",
                    tries: 0,
                    lastError: "SERVER_BUSY: query_limit",
                    failingSince: firstFailure.toISOString(),
                },
            ],
        });
        const cancelled = await app.inject({
            method: "POST",
            url: `/admin/arrivals/${slow}/cancel`,
            headers: ADMIN,
        });
        expect(cancelled.statusCode).toBe(204);
        // Its base is free: the next one is applied.
        expect((await worker.processDue()).applied).toBe(1);
        expect(kind.applied.at(-1)).toBe(next);
        expect(await endedArrivals(state)).toMatchObject([
            { id: slow, how: "cancelled", lastError: "SERVER_BUSY: query_limit" },
        ]);
    });

    it("ends an arrival by hand, and refuses one not due, held back, unknown or gone", async () => {
        const [baseId, otherId] = await insertBases(state, 2);
        const kind = failingKind(new Set());
        const app = await server(kind);
        const cancel = (id: string) =>
            app.inject({ method: "POST", url: `/admin/arrivals/${id}/cancel`, headers: ADMIN });
        const due = await add(state, { dueAt: after(1), baseIds: [baseId] });
        const heldBack = await add(state, { dueAt: after(2), baseIds: [baseId] });
        const later = await add(state, { dueAt: after(120_000), baseIds: [otherId] });
        const unknown = await add(state, { kind: "newer", dueAt: after(1), baseIds: [otherId] });

        expect((await cancel(heldBack)).json()).toMatchObject({ error: "ARRIVAL_WAITING" });
        expect((await cancel(later)).json()).toMatchObject({ error: "ARRIVAL_NOT_DUE" });
        const refusedUnknown = await cancel(unknown);
        expect(refusedUnknown.statusCode).toBe(409);
        expect(refusedUnknown.json()).toMatchObject({ error: "ARRIVAL_KIND_UNKNOWN" });
        expect(refusedUnknown.json<{ message: string }>().message).toContain('"newer"');
        expect((await cancel(randomUUID())).json()).toMatchObject({ error: "ARRIVAL_NOT_FOUND" });

        expect((await cancel(due)).statusCode).toBe(204);
        expect(kind.ended).toEqual([due]);
        expect(await endedArrivals(state)).toMatchObject([{ id: due, how: "cancelled" }]);
        const failed = await app.inject({ url: "/admin/arrivals?failed=true", headers: ADMIN });
        expect(failed.json()).toMatchObject({ arrivals: [{ id: due, state: "cancelled" }] });
        // Its base is free for the next one.
        expect((await cancel(heldBack)).statusCode).toBe(204);
        expect((await cancel(due)).statusCode).toBe(404);
    });

    it("refuses to end an arrival by hand when its kind's safe ending fails, and changes nothing", async () => {
        const [baseId] = await insertBases(state, 1);
        const kind = testKind({
            beforeEnd: () => {
                throw new Error("the ending is broken");
            },
        });
        const app = await server(kind);
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

        const refused = await app.inject({
            method: "POST",
            url: `/admin/arrivals/${id}/cancel`,
            headers: ADMIN,
        });

        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ error: "ARRIVAL_END_FAILED" });
        expect(refused.json<{ message: string }>().message).toContain(
            'kind "test" failed to end it safely: Error: the ending is broken'
        );
        expect(await waitingIds(state)).toEqual([id]);
        expect(await endedArrivals(state)).toEqual([]);
        expect(await settledAt(state, baseId)).toEqual(start);
    });

    it("says why an ending by hand failed before its locks or after its kind's part, and ends it once that is mended", async () => {
        const baseIds = await insertBases(state, 2);
        const { kind, mend } = failsBeforeLocks(baseIds[0]);
        const app = await server(kind);
        const [early, late] = await Promise.all(
            baseIds.map((baseId) => add(state, { dueAt: after(1), baseIds: [baseId] }))
        );
        // The save of what the other's ending changed fails.
        await state.database.execute(`
            create function refuse_report() returns trigger language plpgsql as $$ begin
                raise exception 'told to fail';
            end $$;
            create trigger refuse_report before insert on reports
                for each row execute function refuse_report();
        `);
        const cancel = (id: string) =>
            app.inject({ method: "POST", url: `/admin/arrivals/${id}/cancel`, headers: ADMIN });

        for (const [id, why] of [
            [early, "Error: nobody knows who else"],
            [late, "P0001: told to fail"],
        ]) {
            const refused = await cancel(id);
            expect(refused.statusCode).toBe(409);
            expect(refused.json()).toMatchObject({ error: "ARRIVAL_END_FAILED" });
            expect(refused.json<{ message: string }>().message).toContain(
                `kind "test" failed to end it safely: ${why}`
            );
            expect(await listed(state, id)).toMatchObject({ tries: 0, failedAt: null });
        }
        expect(await endedArrivals(state)).toEqual([]);

        mend();
        await state.database.execute("drop trigger refuse_report on reports");
        for (const id of [early, late]) {
            expect((await cancel(id)).statusCode).toBe(204);
        }
        expect(await endedArrivals(state)).toMatchObject([
            { how: "cancelled" },
            { how: "cancelled" },
        ]);
    });

    it("ends a resting arrival by hand while its kind is woken: the wake-up passes over it, and neither waits for the other", async () => {
        const baseIds = await insertBases(state, 2);
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const kind = testKind({
            beforeEnd: async () => {
                entered.resolve();
                await held.promise;
            },
        });
        const app = await server(kind);
        const [cancelled, other] = await insertResting(2, {
            baseIds,
            retryAt: addMilliseconds(state.now, 60_000),
        });

        const cancelling = app.inject({
            method: "POST",
            url: `/admin/arrivals/${cancelled}/cancel`,
            headers: ADMIN,
        });
        await entered.promise;
        const woken = await transaction(state, ({ arrivals }) =>
            arrivals.wake("test", state.now, {
                wokenBefore: state.now,
                pauseEnded: false,
            })
        );
        held.resolve();

        expect(woken).toBe(1);
        expect((await cancelling).statusCode).toBe(204);
        expect(kind.ended).toEqual([cancelled]);
        expect((await listed(state, other))!.retryAt).toEqual(state.now);
    });

    it("finds an arrival gone that was being applied while it was cancelled", async () => {
        const [baseId] = await insertBases(state, 1);
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const kind = testKind({
            beforeApply: async () => {
                entered.resolve();
                await held.promise;
            },
        });
        const app = await server(kind);
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        const applying = startWorker(state, [kind]).processDue();
        await entered.promise;

        const cancelling = app.inject({
            method: "POST",
            url: `/admin/arrivals/${id}/cancel`,
            headers: ADMIN,
        });
        await expectRowLockWaiters(state.database, "bases", 1);
        held.resolve();

        expect((await applying).applied).toBe(1);
        expect((await cancelling).json()).toMatchObject({ error: "ARRIVAL_NOT_FOUND" });
        expect(kind.ended).toEqual([]);
        expect(await endedArrivals(state)).toEqual([]);
    });

    it("lets maintenance delete ended arrivals after 30 days", async () => {
        const [baseId] = await insertBases(state, 1);
        const app = await server(testKind());
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        const cancelledAt = state.now;
        await app.inject({ method: "POST", url: `/admin/arrivals/${id}/cancel`, headers: ADMIN });
        const prune = async () =>
            (
                await app.inject({
                    method: "POST",
                    url: "/maintenance/prune",
                    headers: { authorization: "Bearer maintenance" },
                })
            ).json<{ endedArrivals: number }>().endedArrivals;

        state.now = addMilliseconds(cancelledAt, 30 * MS_PER_DAY - 1);
        expect(await prune()).toBe(0);
        state.now = addMilliseconds(cancelledAt, 30 * MS_PER_DAY + 1);
        expect(await prune()).toBe(1);
        expect(await endedArrivals(state)).toEqual([]);
    });
});
