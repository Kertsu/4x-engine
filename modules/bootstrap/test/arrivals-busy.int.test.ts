import { ARRIVAL_LOCK_WAIT_MS, PASS_MS } from "@4x-engine/application";
import { addMilliseconds, ServerBusy } from "@4x-engine/core";
import { expect, it, vi } from "vitest";

import {
    add,
    after,
    arrivalDatabase,
    insertBases,
    listed,
    startWorker,
    testReports,
    transaction,
} from "./arrival-fixture.js";
import { addArrival, testArrival, testKind } from "./arrival-kinds.js";
import { terminateSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

/** One arrival for each of the bases, due one after the other from `fromMs` on; their ids. */
function addOneEach(baseIds: ReadonlyArray<string>, fromMs: number): Promise<Array<string>> {
    return transaction(state, async (repositories) => {
        const ids: Array<string> = [];
        for (const [index, baseId] of baseIds.entries()) {
            const plan = testArrival({ dueAt: after(fromMs + index), baseIds: [baseId] });
            ids.push(await addArrival(repositories, plan));
        }
        return ids;
    });
}

// The waits and the pass a tenth of a server's: together the held ones still take longer than a pass.
const [lockWaitMs, passMs] = [ARRIVAL_LOCK_WAIT_MS / 10, PASS_MS / 10];

for (const servers of [1, 2]) {
    it(`applies 40 healthy arrivals behind 25 whose bases are held, on ${servers} server(s), and those once their bases are free`, async () => {
        const baseIds = await insertBases(state, 65);
        const [heldBases, freedBase, others] = [
            baseIds.slice(0, 24),
            baseIds.slice(24, 25),
            baseIds.slice(25),
        ];
        const held = await addOneEach(heldBases, 1);
        const [freed] = await addOneEach(freedBase, 100);
        const healthy = await addOneEach(others, 200);
        // Behind the held ones, of their bases.
        const behind = await addOneEach(heldBases, 300);
        const kind = testKind();
        const workers = Array.from({ length: servers }, () =>
            startWorker(state, [kind], { lockWaitMs, passMs })
        );
        /** Runs passes until so many are applied; far fewer than these do, on any machine. */
        const untilApplied = async (count: number) => {
            for (let passes = 0; passes < 30 && kind.applied.length < count; passes++) {
                await Promise.all(workers.map((worker) => worker.processDue()));
            }
            expect(kind.applied).toHaveLength(count);
        };

        await transaction(state, async ({ bases }) => {
            await bases.lockByIds(heldBases);
            await transaction(state, async ({ bases: alsoBases }) => {
                await alsoBases.lockByIds(freedBase);
                // Each held one once, more than a pass has time for, and then the others.
                await untilApplied(40);
                expect(kind.applied.toSorted()).toEqual(healthy.toSorted());
            });

            // The last of them comes to its turn too, while the others are still held.
            await untilApplied(41);
            expect(kind.applied.at(-1)).toBe(freed);
        });

        await untilApplied(41 + 48);
        // Each once, and what waited behind one after it.
        expect(kind.applied.slice(41).toSorted()).toEqual([...held, ...behind].toSorted());
        for (const [index, id] of held.entries()) {
            expect(kind.applied.indexOf(id)).toBeLessThan(kind.applied.indexOf(behind[index]));
        }
        expect(await testReports(state)).toHaveLength(65 + 24);
    });
}

it("takes turns between held arrivals and one that failed before", async () => {
    const [failedBase, ...heldBases] = await insertBases(state, 6);
    let failures = 0;
    const kind = testKind({
        beforeApply: () => {
            if (failures === 0) {
                failures += 1;
                throw new Error("told to fail");
            }
        },
    });
    // A pass ends after its first busy try.
    const worker = startWorker(state, [kind], { lockWaitMs, passMs: lockWaitMs });
    await add(state, { dueAt: after(1), baseIds: [failedBase] });
    await worker.processDue();
    expect(failures).toBe(1);
    await addOneEach(heldBases, 2);

    await transaction(state, async ({ bases }) => {
        await bases.lockByIds(heldBases);
        // Until each held one was tried, with a turn of theirs after each.
        for (let passes = 0; passes < 2 * heldBases.length; passes++) {
            await worker.processDue();
        }
        expect(kind.applied).toEqual([]);

        state.now = addMilliseconds(state.now, 1_000);
        await worker.processDue();
        await worker.processDue();
        expect(kind.applied).toHaveLength(1);
    });
});

it("tries each of 30 held arrivals again in one pass, so one whose base is free waits for no other pass", async () => {
    const heldBases = await insertBases(state, 30);
    const held = await addOneEach(heldBases, 1);
    const tried = new Set<string>();
    const kind = testKind({
        otherBaseIds: async ({ id }) => {
            tried.add(id);
            return [];
        },
    });
    const worker = startWorker(state, [kind], {
        lockWaitMs: ARRIVAL_LOCK_WAIT_MS,
        passMs: PASS_MS,
    });

    await transaction(state, async ({ bases }) => {
        await bases.lockByIds(heldBases);
        while (tried.size < held.length) {
            await worker.processDue();
        }
        tried.clear();
        await worker.processDue();
        expect(tried.size).toBe(held.length);
    });
});

it("applies the healthy arrivals behind more held ones than a pass leaves out of its searches", async () => {
    const baseIds = await insertBases(state, 1_045);
    await addOneEach(baseIds.slice(0, 1_005), 1);
    const healthy = await addOneEach(baseIds.slice(1_005), 2_000);
    const allApplied = new AbortController();
    const kind = testKind({
        afterApply: () => {
            if (kind.applied.length === healthy.length) {
                allApplied.abort(new Error("all applied"));
            }
        },
    });
    const worker = startWorker(state, [kind], { lockWaitMs: 1 });

    await transaction(state, async ({ bases }) => {
        await bases.lockByIds(baseIds.slice(0, 1_005));
        // It has left out as many as it may, and none of the healthy ones.
        expect(await worker.processDue()).toMatchObject({ applied: 0, failures: [] });
        await expect(worker.processDue({ signal: allApplied.signal })).rejects.toThrow(
            "all applied"
        );
    });

    expect(kind.applied).toEqual(healthy);
});

for (const failedBefore of [false, true]) {
    it(`applies the others beside one that loses its connection at every try, ${failedBefore ? "all in one queue of failed ones" : "none of which ever failed"}`, async () => {
        const baseIds = await insertBases(state, 6);
        const failed = new Set<string>();
        let losing = "";
        let lost = 0;
        const applied: Array<string> = [];
        const kind = testKind({
            beforeApply: async ({ arrival }) => {
                if (failedBefore && !failed.has(arrival.id)) {
                    failed.add(arrival.id);
                    throw new ServerBusy("query_limit", null);
                }
                if (arrival.id === losing) {
                    lost += 1;
                    await terminateSessions(state.database, "state = 'idle in transaction'");
                } else {
                    applied.push(arrival.id);
                }
            },
        });
        const worker = startWorker(state, [kind]);
        // Due first, also for its next try.
        losing = await add(state, { dueAt: after(1), baseIds: [baseIds[0]] });
        if (failedBefore) {
            await worker.processDue();
            state.now = addMilliseconds(state.now, 1);
        }
        const others = await addOneEach(baseIds.slice(1), 2);
        if (failedBefore) {
            await worker.processDue();
        }

        let endedPasses = 0;
        for (let passes = 0; passes < 12; passes++) {
            state.now = addMilliseconds(state.now, 1_000);
            await worker.processDue().catch(() => (endedPasses += 1));
        }

        expect(applied.toSorted()).toEqual(others.toSorted());
        // It is tried again all the while, and that never counts, as a try or as a failure.
        expect(lost).toBeGreaterThanOrEqual(6);
        expect(endedPasses).toBe(lost);
        expect(await listed(state, losing)).toMatchObject({ tries: 0, failures: 0 });
    });
}
