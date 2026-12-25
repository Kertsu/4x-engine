import { randomUUID } from "node:crypto";

import { DomainEventBus, type ArrivalContext } from "@4x-engine/application";
import {
    addMilliseconds,
    ArrivalPending,
    endOf,
    MAX_TRIES,
    scheduleArrival,
} from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createAccount } from "./accounts.js";
import {
    add,
    after,
    arrivalDatabase,
    endedArrivals,
    insertBases,
    listed,
    settledAt,
    slowDown,
    speedUp,
    start,
    startWorker,
    testReports,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import { testArrival, testKind } from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { expectRowLockWaiters } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { expectSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

/** Holds the pause of the test kind, which each note of a failure takes, until it is released. */
async function holdPause() {
    const longAgo = `'${after(0).toISOString()}'`;
    await state.database.execute(
        `insert into arrival_pauses values ('test', ${longAgo}, ${longAgo})`
    );
    const locked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    onTestFinished(() => released.resolve());
    const holding = transaction(state, async ({ arrivals }) => {
        await arrivals.lockPause("test");
        locked.resolve();
        await released.promise;
    });
    await locked.promise;

    return async () => {
        released.resolve();
        await holding;
    };
}

/** Waits until a note of a failure waits for the pause. */
const noteWaits = () =>
    expectSessions(
        state.database,
        `wait_event_type = 'Lock' and query like '%from "arrival_pauses"%for update'`,
        1
    );

/** Publishes an event whose listeners do what they do. */
function publish({ arrival, repositories }: ArrivalContext) {
    repositories.domainEvents.publish("base.founded", {
        baseId: arrival.baseIds[0],
        homeWorldId: randomUUID(),
        at: arrival.dueAt,
    });
}

describe("a try that failed", () => {
    /** What can fail in it, each with the error it notes. */
    const failures = [
        ["its kind throws", "Error: broken"],
        ["a query of its kind fails", "22P02: invalid input syntax for type uuid"],
        ["a query runs past its limit", "SERVER_BUSY: query_limit"],
        ["a listener of its events throws", "Error: deaf"],
    ] as const;

    it.each(failures)(
        "is noted before another server that waits for its base can begin the next: %s",
        async (how, lastError) => {
            const [baseId] = await insertBases(state, 1);
            const id = randomUUID();
            if (how === "a query runs past its limit") {
                await slowDown(state, [id], 30);
            }
            const entered = Promise.withResolvers<void>();
            const waited = Promise.withResolvers<void>();
            const failing = testKind({
                beforeApply: async (context) => {
                    entered.resolve();
                    await waited.promise;
                    if (how === "its kind throws") {
                        throw new Error("broken");
                    }
                    if (how === "a query of its kind fails") {
                        await context.repositories.bases.findById("no uuid");
                    }
                    publish(context);
                },
            });
            const domainEvents = new DomainEventBus(() => {});
            domainEvents.listen("base.founded", () => {
                throw new Error("deaf");
            });
            const next = testKind();
            await add(state, { id, dueAt: after(1), baseIds: [baseId] });
            const release = await holdPause();

            const first = startWorker(state, [failing], {
                domainEvents,
                limits: how === "a query runs past its limit" ? { queryMs: 3_000 } : {},
            }).processDue();
            await entered.promise;
            const second = startWorker(state, [next]).processDue();
            await expectRowLockWaiters(state.database, "bases", 1);
            waited.resolve();
            try {
                await noteWaits();
                // The note waits, and the other server still does for the base.
                await expectRowLockWaiters(state.database, "bases", 1);
            } finally {
                await release();
            }

            expect((await first).failures).toMatchObject([{ arrival: { id } }]);
            expect(await second).toMatchObject({ applied: 0, failures: [] });
            expect(next.applied).toEqual([]);
            const timedOut = how === "a query runs past its limit";
            expect(await listed(state, id)).toMatchObject({
                lastError,
                tries: timedOut ? 0 : 1,
                failures: timedOut ? 0 : 1,
                retryAt: addMilliseconds(state.now, 1_000),
            });
        }
    );

    it("leaves nothing of what it did, nor of its events, beside the note", async () => {
        const [baseId] = await insertBases(state, 1);
        const kind = testKind({
            afterApply: async (context) => {
                await context.repositories.arrivals.add(
                    scheduleArrival(testArrival({ dueAt: after(2), baseIds: [baseId] }))
                );
                publish(context);
            },
        });
        const heard = vi.fn();
        const domainEvents = new DomainEventBus(() => {});
        domainEvents.listen("base.founded", async (_event, { repositories, afterCommit }) => {
            afterCommit(heard);
            // Its base is saved and it is off the list by now.
            expect(await repositories.arrivals.findById(id)).toBeNull();
            throw new Error("deaf");
        });
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

        const pass = await startWorker(state, [kind], { domainEvents }).processDue();
        await domainEvents.idle();

        expect(pass.failures).toMatchObject([{ arrival: { id }, tries: 1 }]);
        expect(kind.applied).toEqual([id]);
        expect(heard).not.toHaveBeenCalled();
        expect(await waitingIds(state)).toEqual([id]);
        expect(await testReports(state)).toEqual([]);
        expect(await settledAt(state, baseId)).toEqual(start);
        expect(await listed(state, id)).toMatchObject({ tries: 1, lastError: "Error: deaf" });
    });

    it("is noted in a transaction of its own when its note fails in the first", async () => {
        const [baseId] = await insertBases(state, 1);
        const id = await add(state, { dueAt: after(1), baseIds: [baseId] });
        // Refuses the first note; a sequence counts on when a transaction is undone.
        await state.database.execute(`
            create sequence notes;
            create function refuse_first() returns trigger language plpgsql as $$ begin
                if nextval('notes') = 1 then
                    raise exception 'told to fail';
                end if;
                return new;
            end $$;
            create trigger refuse_first before update on arrivals
                for each row execute function refuse_first();
        `);
        const kind = testKind({
            beforeApply: () => {
                throw new Error("broken");
            },
        });

        const pass = await startWorker(state, [kind]).processDue();

        expect(pass.failures).toMatchObject([{ arrival: { id }, tries: 1 }]);
        expect(await listed(state, id)).toMatchObject({ tries: 1, lastError: "Error: broken" });
    });
});

/** Queries that each take a moment, for `ms`. */
async function shortQueries({ arrival, repositories }: ArrivalContext, ms: number) {
    const until = performance.now() + ms;
    while (performance.now() < until) {
        await repositories.arrivals.findById(arrival.id);
    }
}

describe("a try that would lose its transaction to a time limit", () => {
    const LIMITS = { queryMs: 3_000, transactionMs: 6_000, idleTransactionMs: 4_000, lockMs: 500 };
    const REQUESTS = 3;

    it.each([1, 2])(
        "is noted before the next begins, while requests for its base keep coming to %i server(s)",
        async (servers) => {
            let slow = true;
            const tries: Array<string> = [];
            const late = Promise.withResolvers<unknown>();
            const cases = {
                "many short queries": {
                    work: (context: ArrivalContext) => shortQueries(context, 60_000),
                    lastError: "SERVER_BUSY: transaction_limit",
                },
                // Its report hangs (see slowDown), after half of the time.
                "a query that hangs": {
                    work: (context: ArrivalContext) => shortQueries(context, 3_000),
                    lastError: "SERVER_BUSY: transaction_limit",
                },
                "an idle moment": {
                    work: async ({ arrival, repositories }: ArrivalContext) => {
                        // Past its idle limit of 3 seconds, with some of its 4.5 left.
                        await new Promise((resolve) => setTimeout(resolve, 3_500));
                        const removing = repositories.arrivals.remove(arrival.id);
                        late.resolve(removing.catch((error: unknown) => error));
                        await removing;
                    },
                    lastError: "SERVER_BUSY: idle_transaction_limit",
                },
            };
            const names = Object.keys(cases);
            const kinds = Object.entries(cases).map(([name, { work }]) =>
                testKind({
                    kind: name,
                    beforeApply: async (context) => {
                        if (slow) {
                            tries.push(name);
                            await work(context);
                        }
                    },
                })
            );
            const baseIds = await insertBases(state, names.length);
            const ids = await Promise.all(
                names.map((kind, index) =>
                    add(state, { kind, dueAt: after(1), baseIds: [baseIds[index]] })
                )
            );
            await slowDown(state, [ids[names.indexOf("a query that hangs")]], 30);
            const all = Array.from({ length: servers }, () =>
                startWorker(state, kinds, {
                    limits: LIMITS,
                    lockWaitMs: LIMITS.lockMs,
                    poolSize: REQUESTS * names.length,
                })
            );

            // Each asks again as soon as it has its answer, until the failure is noted.
            const ask = async (service: (typeof all)[number], index: number) => {
                for (;;) {
                    const answer: unknown = await service
                        .catchUp([baseIds[index]], endOf(state.now), { left: 1 })
                        .catch((error: unknown) => error);
                    expect(answer).toBeInstanceOf(ArrivalPending);
                    // No second try of any of them.
                    expect(tries).toEqual([...new Set(tries)]);
                    if ((await listed(state, ids[index]))?.failedAt) {
                        return;
                    }
                }
            };
            await Promise.all(
                all.flatMap((service) =>
                    names.flatMap((_, index) =>
                        Array.from({ length: REQUESTS }, () => ask(service, index))
                    )
                )
            );

            expect(tries).toHaveLength(names.length);
            // What an abandoned try still asks for never reaches the database.
            expect(await late.promise).toBeInstanceOf(Error);
            const rows = await Promise.all(ids.map((id) => listed(state, id)));
            expect(rows).toEqual(
                Object.values(cases).map(({ lastError }) => ({
                    lastError,
                    tries: 0,
                    failures: 0,
                    failedAt: state.now,
                    retryAt: addMilliseconds(state.now, 1_000),
                }))
            );
            expect(await testReports(state)).toEqual([]);

            // One that works clears it, once its next try has come.
            slow = false;
            await speedUp(state);
            expect((await all[0].processDue()).applied).toBe(0);
            state.now = addMilliseconds(state.now, 1_000);
            expect(await all.at(-1)!.processDue()).toMatchObject({
                applied: names.length,
                failures: [],
            });
            expect(await waitingIds(state)).toEqual([]);
            expect(await testReports(state)).toHaveLength(names.length);
        }
    );
});

const POOL_SIZE = 10;

/** Runs like the real one, and skips the waits between the tries (see skipWait). */
let aheadMs = 0;
const running = { now: () => addMilliseconds(new Date(), aheadMs) };

/** Moves that clock to the next try, once each that failed fewer than MAX_TRIES times waits. */
async function skipWait(ids: ReadonlyArray<string>) {
    const rows = await Promise.all(ids.map((id) => listed(state, id)));
    const waits = rows
        .filter((row) => row !== null && row.failures < MAX_TRIES)
        .map((row) => (row?.retryAt?.getTime() ?? 0) - running.now().getTime());
    if (waits.length > 0) {
        aheadMs += Math.max(0, Math.min(...waits));
    }
}

/** A server with its worker, by the clock above. */
async function server(kind: ReturnType<typeof testKind>): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: running,
        databasePoolSize: POOL_SIZE,
        arrivalsPollMs: 100,
        arrivalKinds: [kind],
    });
    onTestFinished(() => app.close());
    return app;
}

async function players(app: FastifyInstance, count: number) {
    const founded: Array<{ id: string; read: () => Promise<number> }> = [];
    for (let index = 0; index < count; index++) {
        const { headers } = await createAccount(app);
        const response = await app.inject({ method: "POST", url: "/bases", headers });
        expect(response.statusCode).toBe(201);
        const { id } = response.json<{ id: string }>();
        const read = async () => (await app.inject({ url: `/bases/${id}`, headers })).statusCode;
        founded.push({ id, read });
    }
    return founded;
}

/** Lets each of them ask again as soon as it has its answer; returns what ends that. */
function askAll(all: ReadonlyArray<{ read: () => Promise<number> }>) {
    const over = new AbortController();
    const answers = new Set<number>();
    const asking = all.map(async ({ read }) => {
        while (!over.signal.aborted) {
            answers.add(await read());
        }
    });
    const stop = async () => {
        over.abort();
        await Promise.all(asking);
        return answers;
    };
    onTestFinished(async () => {
        await stop();
    });
    return stop;
}

/** Fails every try after it worked for a moment, as a big landing does. */
function brokenKind() {
    const tries = new Map<string, number>();
    const kind = testKind({
        beforeApply: async ({ arrival: { id } }) => {
            tries.set(id, (tries.get(id) ?? 0) + 1);
            await new Promise((resolve) => setTimeout(resolve, 100));
            throw new Error("broken");
        },
    });
    return { kind, tries };
}

describe("while all of its players ask all the time, on a server with 10 connections", () => {
    it("ends one of 30 bases that always fails, after 6 tries", async () => {
        const { kind, tries } = brokenKind();
        const all = await players(await server(kind), 30);
        const dueAt = running.now();
        const id = await add(state, { dueAt, baseIds: all.map((player) => player.id) });
        const stop = askAll(all);

        // On a busy machine the worker gets its turn between those requests late, so the tries are
        // counted, not the time: a failure nobody notes brings one more.
        const ended = async () => {
            await skipWait([id]);
            return endedArrivals(state);
        };
        await expect
            .poll(ended, { timeout: 600_000, interval: 50 })
            .toMatchObject([{ id, how: "failed", tries: MAX_TRIES }]);
        const answers = await stop();

        expect(tries.get(id)).toBe(MAX_TRIES);
        expect(answers).toEqual(new Set([200, 503]));
        for (const { read } of all) {
            expect(await read()).toBe(200);
        }
    });

    it("pauses the kind of three such at once, and ends none", async () => {
        const { kind, tries } = brokenKind();
        const all = await players(await server(kind), 30);
        const dueAt = running.now();
        const ids = await Promise.all(
            [0, 10, 20].map((from) =>
                add(state, {
                    dueAt,
                    baseIds: all.slice(from, from + 10).map((player) => player.id),
                })
            )
        );
        const stop = askAll(all);

        const rows = async () => {
            await skipWait(ids);
            return Promise.all(ids.map((id) => listed(state, id)));
        };
        await expect
            .poll(async () => (await rows()).every((row) => row && row.failures >= MAX_TRIES), {
                timeout: 600_000,
                interval: 50,
            })
            .toBe(true);
        await stop();

        // All but the first failures or two came in the pause, which doesn't count them.
        for (const row of await rows()) {
            expect(row!.tries).toBeLessThan(MAX_TRIES - 1);
            expect(row!.failures).toBe(MAX_TRIES);
        }
        ids.forEach((id) => expect(tries.get(id)).toBe(MAX_TRIES));
        expect(await endedArrivals(state)).toEqual([]);
    });
});
