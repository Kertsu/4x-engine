import {
    ARRIVAL_LOCK_WAIT_MS,
    ArrivalService,
    DomainEventBus,
    PASS_MS,
} from "@4x-engine/application";
import {
    compareScheduledArrivals,
    MAX_TRIES,
    ServerBusy,
    type ArrivalRepository,
    type ContentPack,
    type ListedArrival,
    type Repositories,
    type NotingUnitOfWork,
} from "@4x-engine/core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** What an arrival's `nth` try at `nowMs` comes to, and how long it takes. */
type Work = (nth: number, nowMs: number) => { ms: number; fails?: "slow" | "broken" };
type Planned = {
    kind: string;
    dueMs: number;
    work: Work;
    /** Until when someone else holds its locks, if they do at `nowMs`. */
    heldUntil?: (nowMs: number) => number;
};
/** A try that began: how long after the arrival was due for it, and what had failed before. */
type Try = { plan: Planned; atMs: number; waitedMs: number; group: string };

const WORKS = { ms: 20 };
/** Runs to the default limit of a query. */
const TOO_SLOW = { ms: 10 * SECOND, fails: "slow" } as const;
const BROKEN = { ...WORKS, fails: "broken" } as const;

afterEach(() => vi.restoreAllMocks());

/** The parts of a `T` that the worker uses here; the others are missing. */
function partOf<T extends object>(part: { [Key in keyof T]?: Partial<T[Key]> }): T {
    return Object.assign(Object.create(null), part);
}

/** Numbers that look random and are the same each time (mulberry32). */
function randomFrom(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
}

/** Fails its first `times` tries in this way, and works then. */
function failsFirst(times: number, failure: ReturnType<Work>): Work {
    return (nth) => (nth <= times ? failure : WORKS);
}

/** The longest that any of these waited for a try after it was due for it. */
function longestWaitMs(tries: ReadonlyArray<Try>): number {
    return Math.max(...tries.map(({ waitedMs }) => waitedMs));
}

/** One of `kind` every `everyMs` from `fromMs` on, until `untilMs`. */
function stream(
    kind: string,
    everyMs: number,
    { fromMs = 0, untilMs, work }: { fromMs?: number; untilMs: number; work: Work }
): Array<Planned> {
    const count = Math.ceil((untilMs - fromMs) / everyMs);
    return Array.from({ length: count }, (_, index) => ({
        kind,
        dueMs: Math.floor(fromMs + index * everyMs),
        work,
    }));
}

/** Holds the locks for the first half of every `periodMs`, which begins at `offset` of one. */
function heldHalfOf(periodMs: number, offset: number): Planned["heldUntil"] {
    return (nowMs) => {
        const heldForMs = (nowMs + Math.floor(offset * periodMs)) % periodMs;
        return nowMs + periodMs / 2 - heldForMs;
    };
}

/** The list in memory, for arrivals each alone at a point, which is locked for its try. */
function memoryList(
    rows: Map<string, ListedArrival>,
    sleep: (ms: number) => Promise<void>,
    /** How long someone else still holds the locks of an arrival. */
    heldMs: (id: string) => number
) {
    const locked = new Set<string>();
    const pauses = new Map<string, { until: Date; wokenAt: Date | null }>();
    const failing = (kind: string, exceptId?: string) =>
        [...rows.values()].filter((row) => row.kind === kind && row.failure && row.id !== exceptId);
    const pausedUntil = async (kind: string) => pauses.get(kind)?.until ?? null;
    const read = async (id: string) => rows.get(id) ?? null;

    const arrivalsOf = (held: Set<string>): Partial<ArrivalRepository> => ({
        findById: read,
        lockById: read,
        async lockPoints([{ pointId }], wait) {
            if (locked.has(pointId) || heldMs(pointId) > 0) {
                await sleep(Math.min(wait!.waitMs, heldMs(pointId) || Infinity));
            }
            if (locked.has(pointId) || heldMs(pointId) > 0) {
                throw new ServerBusy("lock_limit", null);
            }
            locked.add(pointId);
            held.add(pointId);
        },
        hasEarlier: async () => false,
        overdueInvolving: async () => [],
        remove: async (id) => rows.delete(id),
        end: async ({ id }) => void rows.delete(id),
        due: async ({ now, skipIds, limit }) =>
            [...rows.values()]
                .filter((row) => !row.failure && row.dueAt <= now && !skipIds.includes(row.id))
                .toSorted(compareScheduledArrivals)
                .slice(0, limit),
        async dueRetries({ now, skipIds, limit }) {
            const due = [...rows.values()]
                .filter((row) => row.retryAt && row.retryAt <= now && !skipIds.includes(row.id))
                .toSorted((left, right) => left.retryAt!.getTime() - right.retryAt!.getTime());
            const taken = new Map<string, number>();
            return due.filter(({ failure, kind }) => {
                const queue = `${failure!.group} ${kind}`;
                taken.set(queue, (taken.get(queue) ?? 0) + 1);
                return taken.get(queue)! <= limit;
            });
        },
        dueOfOtherKinds: async () => [],
        countFailing: async (kind, exceptId) => failing(kind, exceptId).length,
        pausedUntil,
        lockPause: pausedUntil,
        holdPause: async (kind, until) =>
            void pauses.set(kind, { wokenAt: null, ...pauses.get(kind), until }),
        endedPauses: async () => [],
        async wake(kind, now, { wokenBefore }) {
            const pause = pauses.get(kind);
            if (!pause || (pause.wokenAt && pause.wokenAt > wokenBefore)) {
                return null;
            }
            pause.wokenAt = now;
            const resting = failing(kind).filter((row) => row.failure!.failures >= MAX_TRIES);
            resting.forEach((row) => rows.set(row.id, { ...row, retryAt: now }));
            return resting.length;
        },
        async recordFailure(id, seen, { counted, timedOut, retryAt, ...note }) {
            const row = rows.get(id);
            const last = row?.failure;
            const passedOver = locked.has(id) && !held.has(id);
            if (!row || passedOver || last?.failedAt.getTime() !== seen.failedAt?.getTime()) {
                return false;
            }
            const failure = {
                ...note,
                tries: (last?.tries ?? 0) + (counted ? 1 : 0),
                failures: (last?.failures ?? 0) + (timedOut ? 0 : 1),
                firstFailedAt: last?.firstFailedAt ?? note.failedAt,
            };
            rows.set(id, { ...row, failure, retryAt });
            return true;
        },
    });

    const runNoting: NotingUnitOfWork["runNoting"] = async (work, note) => {
        const held = new Set<string>();
        const repositories = partOf<Repositories>({
            arrivals: arrivalsOf(held),
            bases: {
                lockByIds: async () => {},
                lockAttacksOn: async () => {},
                lockReinforcementsOf: async () => {},
            },
            events: { limitSnapshotWait: () => {} },
            mapPoints: {},
        });
        let keeps = false;
        try {
            return await work(repositories, async () => void (keeps = true));
        } catch (error) {
            if (!keeps) {
                throw error;
            }
            return await note(error, repositories);
        } finally {
            held.forEach((id) => locked.delete(id));
        }
    };

    return partOf<NotingUnitOfWork>({
        run: (work) => runNoting(work, (error) => Promise.reject(error)),
        runNoting,
    });
}

/**
 * Runs the real ArrivalService on `servers` servers, a pass a second each, over a list in memory
 * and a time that passes only while a try works or waits: an hour of it takes a second or so.
 * Returns the tries that began within `forMs`, and when each arrival was applied.
 */
async function simulate(
    planned: ReadonlyArray<Planned>,
    {
        servers,
        forMs,
        restartMs = Infinity,
    }: {
        servers: number;
        forMs: number;
        /** How long each server lives before a new one takes its place. */
        restartMs?: number;
    }
) {
    let nowMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const sleepers = new Set<{ atMs: number; wake: () => void }>();
    const sleep = (ms: number) =>
        new Promise<void>((wake) => sleepers.add({ atMs: nowMs + ms, wake }));

    const plans = new Map(planned.map((plan, index) => [String(index).padStart(6, "0"), plan]));
    const rows = new Map(
        [...plans].map(([id, { kind, dueMs }]): [string, ListedArrival] => {
            const point = { worldId: "world", pointId: id };
            const dueAt = new Date(dueMs);
            const arrival = { id, kind, rank: 50, dueAt, baseIds: [], point, detailId: null };
            return [id, { ...arrival, failure: null, retryAt: null }];
        })
    );
    const tries: Array<Try> = [];
    const triesOf = new Map<string, number>();
    const appliedAtMs = new Map<Planned, number>();
    const kinds = [...new Set(planned.map(({ kind }) => kind))].map((kind) => ({
        kind,
        async apply({ arrival: { id } }: { arrival: { id: string } }) {
            const plan = plans.get(id)!;
            const { dueAt, retryAt, failure } = rows.get(id)!;
            const waitedMs = nowMs - (retryAt ?? dueAt).getTime();
            tries.push({ plan, atMs: nowMs, waitedMs, group: failure?.group ?? "never" });
            const nth = (triesOf.get(id) ?? 0) + 1;
            triesOf.set(id, nth);
            const { ms, fails } = plan.work(nth, nowMs);
            await sleep(ms);
            if (fails) {
                throw fails === "slow" ? new ServerBusy("query_limit", null) : new Error(fails);
            }
            appliedAtMs.set(plan, nowMs);
            return [];
        },
        end: async () => [],
    }));

    const unitOfWork = memoryList(rows, sleep, (id) =>
        Math.max(0, (plans.get(id)!.heldUntil?.(nowMs) ?? 0) - nowMs)
    );
    const runServer = async (index: number) => {
        const start = () =>
            new ArrivalService(
                partOf<ContentPack>({}),
                { now: () => new Date(nowMs) },
                unitOfWork,
                new DomainEventBus(() => {}),
                kinds,
                { lockWaitMs: ARRIVAL_LOCK_WAIT_MS, passMs: PASS_MS }
            );
        let worker = start();
        let bornMs = nowMs;
        // Their passes don't start together.
        await sleep(Math.floor((index * SECOND) / servers));
        for (;;) {
            if (nowMs - bornMs >= restartMs) {
                worker = start();
                bornMs = nowMs;
            }
            const startedMs = nowMs;
            await worker.processDue();
            await sleep(SECOND - ((nowMs - startedMs) % SECOND));
        }
    };
    let failed: unknown = null;
    for (let index = 0; index < servers; index++) {
        runServer(index).catch((error: unknown) => (failed = error));
    }

    for (;;) {
        // First all that goes on without time passing.
        await new Promise((resolve) => setImmediate(resolve));
        if (failed) {
            throw failed;
        }
        const next = [...sleepers].reduce((first, other) =>
            other.atMs < first.atMs ? other : first
        );
        if (next.atMs > forMs) {
            return { tries, appliedAtMs };
        }
        nowMs = next.atMs;
        sleepers.delete(next);
        next.wake();
    }
}

describe("while a kind is always too slow", () => {
    for (const [servers, everyMs] of [
        [1, 40 * SECOND],
        [2, 20 * SECOND],
    ] as const) {
        it(`applies an arrival that ran past a time limit twice, with a new one too slow every ${everyMs / SECOND} s on ${servers} server(s)`, async () => {
            for (const dueMs of [100, 107, 113, 121, 133, 139].map((at) => at * SECOND)) {
                const healthy: Planned = {
                    kind: "healthy",
                    dueMs,
                    work: failsFirst(2, TOO_SLOW),
                };
                const slow = stream("slow", everyMs, {
                    untilMs: 10 * MINUTE,
                    work: () => TOO_SLOW,
                });
                const { tries, appliedAtMs } = await simulate([...slow, healthy], {
                    servers,
                    forMs: 10 * MINUTE,
                });

                const second = tries.filter(({ plan }) => plan === healthy)[1];
                const worksFromMs = second.atMs + TOO_SLOW.ms;
                const appliedMs = appliedAtMs.get(healthy) ?? Infinity;
                expect(appliedMs - worksFromMs).toBeLessThanOrEqual(100 * SECOND);
            }
        });
    }

    it("applies all that a slow database held up in a turn or two, not one a turn", async () => {
        const quickAtMs = 15 * MINUTE;
        const slow = stream("slow", 40 * SECOND, { untilMs: 25 * MINUTE, work: () => TOO_SLOW });
        const healthy = stream("healthy", 10 * SECOND, {
            untilMs: quickAtMs,
            work: (_, nowMs) => (nowMs >= 5 * MINUTE && nowMs < quickAtMs ? TOO_SLOW : WORKS),
        });
        const { tries, appliedAtMs } = await simulate([...slow, ...healthy], {
            servers: 1,
            forMs: 25 * MINUTE,
        });

        const heldUp = tries.filter(
            ({ plan, group }) => plan.kind === "healthy" && group !== "never"
        );
        expect(new Set(heldUp.map(({ plan }) => plan)).size).toBeGreaterThan(15);
        const lastMs = Math.max(...healthy.map((plan) => appliedAtMs.get(plan) ?? Infinity));
        expect(lastMs - quickAtMs).toBeLessThanOrEqual(5 * MINUTE);
    });

    it("tries a brief failure again after two long tries at most, not a third", async () => {
        for (const everyMs of [40 * SECOND, 50 * SECOND]) {
            const untilMs = 20 * MINUTE;
            const slow = stream("slow", everyMs, { untilMs, work: () => TOO_SLOW });
            const brief = stream("brief", 3 * SECOND, { untilMs, work: failsFirst(1, BROKEN) });
            const { tries } = await simulate([...slow, ...brief], { servers: 1, forMs: untilMs });

            const retries = tries.filter(({ group }) => group === "brief");
            expect(retries.length).toBeGreaterThan(300);
            expect(longestWaitMs(retries)).toBeLessThanOrEqual(2 * TOO_SLOW.ms + 5 * SECOND);
        }
    });
});

it("tries a brief failure again at once while a thousand of another kind that work again are applied", async () => {
    // Twenty seconds of them.
    const fixed = Array.from({ length: 1_000 }, () => ({
        kind: "fixed",
        dueMs: 0,
        work: failsFirst(1, { ...BROKEN, ms: 1 }),
    }));
    const brief = stream("brief", SECOND, {
        fromMs: 3 * SECOND,
        untilMs: 13 * SECOND,
        work: failsFirst(1, BROKEN),
    });
    const { tries } = await simulate([...fixed, ...brief], { servers: 1, forMs: MINUTE });

    const retries = tries.filter(({ plan, group }) => plan.kind === "brief" && group === "brief");
    expect(retries).toHaveLength(10);
    expect(longestWaitMs(retries)).toBeLessThanOrEqual(2 * SECOND);
});

for (const [heldMs, everyMs] of [
    [100, 120],
    // Free for a moment twice a second, when a pass that starts each second never tries it.
    [480, 500],
]) {
    for (const others of [0, 9, 59]) {
        it(`applies an arrival whose base is locked for ${heldMs} of every ${everyMs} ms, set aside with ${others} that stay held`, async () => {
            const heldForever = Array.from({ length: others }, () => ({
                kind: "test",
                dueMs: 0,
                work: () => WORKS,
                heldUntil: () => Infinity,
            }));
            // Until then its base is held too, and it is set aside with the others.
            const fromMs = 40 * SECOND;
            const contended: Planned = {
                kind: "test",
                dueMs: 0,
                work: () => WORKS,
                heldUntil: (nowMs) =>
                    nowMs < fromMs ? fromMs : nowMs - (nowMs % everyMs) + heldMs,
            };
            const { appliedAtMs } = await simulate([...heldForever, contended], {
                servers: 1,
                forMs: 3 * MINUTE,
            });

            const appliedMs = appliedAtMs.get(contended) ?? Infinity;
            expect(appliedMs).toBeGreaterThan(fromMs);
            // Its tenth try at the latest, in a pass each.
            const passMs = (others + 1) * 100 + SECOND;
            expect(appliedMs - fromMs).toBeLessThanOrEqual(10 * passMs + SECOND);
        });
    }
}

it("applies one of 60 set aside within a pass or so of when its base is free, whenever that is", async () => {
    const setAsideMs = 40 * SECOND;
    // Twenty are freed, one every five seconds; the others stay held.
    const freedAtMs = (index: number) =>
        index % 3 === 0 ? setAsideMs + (index / 3) * 5 * SECOND : Infinity;
    const planned = Array.from({ length: 60 }, (_, index) => ({
        kind: "test",
        dueMs: 0,
        work: () => WORKS,
        heldUntil: () => freedAtMs(index),
    }));
    const { appliedAtMs } = await simulate(planned, { servers: 1, forMs: 3 * MINUTE });

    const waitsMs = planned
        .map((plan, index) => (appliedAtMs.get(plan) ?? Infinity) - freedAtMs(index))
        .filter((_, index) => index % 3 === 0);
    expect(waitsMs).toHaveLength(20);
    expect(Math.min(...waitsMs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...waitsMs)).toBeLessThanOrEqual(8 * SECOND);
});

for (const { when, seeds, heldShare = 0, restartMs } of [
    { when: "whatever the kinds, their failures and the servers", seeds: [0, 1, 2, 3] },
    { when: "also when one in ten is held half of the time", seeds: [8, 15, 66], heldShare: 0.1 },
    {
        when: "also when each server starts anew every 100 seconds",
        seeds: [4, 30, 48],
        restartMs: 100 * SECOND,
    },
]) {
    it(`tries every healthy arrival within a turn of each queue of those too slow, ${when}`, async () => {
        const forMs = 40 * MINUTE;
        const untilMs = forMs - 10 * MINUTE;
        for (const seed of seeds) {
            const random = randomFrom(seed);
            vi.spyOn(Math, "random").mockImplementation(random);
            const upTo = (most: number) => Math.floor(random() * (most + 1));
            const servers = 1 + (seed % 3);
            const [slowKinds, brokenKinds, healthyKinds] = [1 + upTo(2), upTo(2), 1 + upTo(2)];
            const planned: Array<Planned> = [];
            /** One of `count` kinds every `everyMs` or so, each with work of its own. */
            const mixed = (name: string, count: number, everyMs: number, workOf: () => Work) => {
                let atMs = count > 0 ? random() * everyMs : untilMs;
                while (atMs < untilMs) {
                    const kind = `${name} ${upTo(count - 1)}`;
                    const isHeld = name === "healthy" && heldShare > 0 && random() < heldShare;
                    const heldUntil = isHeld ? heldHalfOf(10 * SECOND, random()) : undefined;
                    planned.push({ kind, dueMs: Math.floor(atMs), work: workOf(), heldUntil });
                    atMs += everyMs * (0.5 + random());
                }
            };
            // About one every 40 seconds for each server that runs past the limit, one in ten healthy.
            const slowMs = (40 * SECOND) / servers;
            mixed("slow", slowKinds, slowMs / 0.9, () => () => TOO_SLOW);
            mixed("healthy", healthyKinds, slowMs / 0.1, () => failsFirst(1 + upTo(1), TOO_SLOW));
            mixed("broken", brokenKinds, 4 * SECOND, () => () => BROKEN);
            mixed("healthy", healthyKinds, 2 * SECOND, () =>
                failsFirst(random() < 0.2 ? 1 + upTo(2) : 0, BROKEN)
            );
            const { tries, appliedAtMs } = await simulate(planned, { servers, forMs, restartMs });

            // A turn of each of the two queues of a kind too slow that share a credit, and the one
            // under way: 40 seconds each to pay it back, and up to 20 of the other tries in between.
            const boundMs = (2 * slowKinds + 1) * MINUTE;
            const healthy = planned.filter(({ kind }) => kind.startsWith("healthy"));
            expect(healthy.filter((plan) => !appliedAtMs.has(plan))).toEqual([]);
            const waits = tries.filter(({ plan }) => plan.kind.startsWith("healthy"));
            expect(longestWaitMs(waits), `seed ${seed}`).toBeLessThanOrEqual(boundMs);
        }
    });
}
