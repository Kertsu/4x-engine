import {
    addMilliseconds,
    MS_PER_SECOND,
    mergeInvolvement,
    RetryWork,
    sameInvolvement,
    ServerBusy,
    type Base,
    type BusyReason,
    type Clock,
    type ContentPack,
    type Involvement,
    type ScheduledArrival,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ActionRepositories } from "../action/player-actions.js";
import { settleBase } from "../base/base-settlement.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import { snapshotReportProfiles } from "../report/report-profiles.js";
import { involvementOf } from "./arrival-involvement.js";
import type { ArrivalKind } from "./arrival-kinds.js";

/**
 * How long a server waits for the locks of an arrival's bases and map point, unless the ordinary
 * limit on a lock is shorter. A player's action holds them for milliseconds, as a rule.
 */
export const ARRIVAL_LOCK_WAIT_MS = 500;

/**
 * The limits an arrival hits by itself once its work started: waiting for its locks, which leaves
 * it for the next pass, and a query, its transaction or an idle moment taking too long, which is
 * its failure, as when its kind throws. Other reasons are the database's, and end the pass.
 */
const ARRIVAL_LIMITS: ReadonlySet<BusyReason> = new Set([
    "lock_limit",
    "query_limit",
    "transaction_limit",
    "idle_transaction_limit",
]);

/**
 * How many arrivals one pass leaves out of its searches at most, because they were busy, held
 * back or failing. A pass that has left out this many ends, and the next one starts again with
 * those failing only: the list goes with each search, so it is kept short.
 */
const MAX_SKIPPED_IDS = 1_000;

/** How many due arrivals one query takes. */
const DEFAULT_BATCH_SIZE = 100;

/** How often a server looks for due arrivals of kinds it doesn't know, and warns of them. */
export const UNKNOWN_KINDS_CHECK_MS = 60 * MS_PER_SECOND;

/** How long after its first failure an arrival is tried again; it doubles with each try. */
const FIRST_RETRY_MS = MS_PER_SECOND;

/** The longest wait between two tries of a failing arrival. */
export const LONGEST_RETRY_MS = 60 * MS_PER_SECOND;

/**
 * How long a pass goes on at most, besides the arrival in progress: what it did is logged when it
 * ends, and what it left out comes back with the next one. A steady stream of arrivals would keep
 * it going for as long as it lasts.
 */
export const PASS_MS = 10 * MS_PER_SECOND;

/** How the service waits for locks and reads the list. */
export type ArrivalSettings = {
    /**
     * How long to wait for the locks of an arrival's bases and map point. Then it is left for the
     * next pass, and the others go on: a player's long action can't hold up unrelated arrivals.
     */
    lockWaitMs: number;
    /** How many due arrivals one query takes; default 100. */
    batchSize?: number;
    /** How long a pass goes on at most, besides the arrival in progress; default PASS_MS. */
    passMs?: number;
};

/** An arrival whose kind failed on this server, and when it is tried again. */
export type ArrivalFailure = {
    arrival: ScheduledArrival;
    error: unknown;
    /** How many times it failed in a row on this server. */
    tries: number;
    retryAt: Date;
};

/** What a pass did, for the log. */
export type ArrivalPass = {
    applied: number;
    /** Arrivals whose kind failed in this pass. They are tried again later, more and more rarely. */
    failures: Array<ArrivalFailure>;
    /** Due arrivals of kinds this server doesn't know, when it looked for them in this pass. */
    unknownKinds: Array<{ kind: string; count: number }>;
};

/** What processing one arrival came to. */
type Outcome =
    /** Applied, saved and removed. */
    | "applied"
    /** Removed by someone else meanwhile: applied, or recalled. */
    | "gone"
    /** Moved to a later time meanwhile. */
    | "notDue"
    /** An earlier arrival involving its bases or map point has to go first. */
    | "waiting"
    /** Its kind isn't one this server knows. */
    | "unknown"
    /** Its locks weren't free within `lockWaitMs`. */
    | "busy";

type Retry = { tries: number; retryAt: Date };

/**
 * Processes due arrivals on time, each in a transaction of its own, oldest first, so that what
 * players share happens once, in the decided order (see compareScheduledArrivals), whether anyone
 * reads it or not. Every server runs it; they share the work through the locks.
 *
 * An arrival waits while an earlier one involving one of its bases or its map point is still on the
 * list, and unrelated ones go on meanwhile. One of a kind this server doesn't know stays for a
 * server that does, and one whose kind fails is tried again, ever more rarely; both hold back the
 * later arrivals of their bases and map point, and nothing else.
 */
export class ArrivalService {
    private readonly kinds: ReadonlyMap<string, ArrivalKind>;
    /** Failing arrivals by id, on this server. */
    private readonly retries = new Map<string, Retry>();
    /** When this server last looked for kinds it doesn't know, by its clock. */
    private lastUnknownCheck: Date | null = null;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        /** A lane of its own, so no other background work holds it up. */
        private readonly unitOfWork: UnitOfWork,
        /** Where the kinds publish their domain events: the server's, with its listeners. */
        private readonly domainEvents: DomainEventBus,
        kinds: ReadonlyArray<ArrivalKind>,
        private readonly settings: ArrivalSettings
    ) {
        const byName = new Map<string, ArrivalKind>();
        for (const kind of kinds) {
            if (byName.has(kind.kind)) {
                throw new Error(`the arrival kind "${kind.kind}" is registered twice`);
            }
            byName.set(kind.kind, kind);
        }
        this.kinds = byName;
    }

    /**
     * Processes every arrival that is due by this server's clock, and those that become due
     * meanwhile, until none is left that can be applied now: a backlog doesn't wait for the next
     * pass. Starts no unit of work once `signal` is aborted and throws its reason, but finishes the
     * arrival in progress first.
     *
     * It returns after PASS_MS at the latest, besides the arrival in progress, and the next pass
     * goes on. `report` gets what it did when it ends, also when it throws.
     *
     * Throws `SERVER_BUSY` when the database can't be reached or a limit was hit before an
     * arrival's work started; the arrivals not yet processed wait for the next pass. A limit hit
     * by an arrival's own work leaves it for later, as a failure (see ARRIVAL_LIMITS).
     */
    async processDue({
        signal,
        report,
    }: { signal?: AbortSignal; report?: (pass: ArrivalPass) => void } = {}): Promise<ArrivalPass> {
        const pass: ArrivalPass = { applied: 0, failures: [], unknownKinds: [] };
        try {
            await this.runPass(pass, signal);
            return pass;
        } finally {
            report?.(pass);
        }
    }

    /** Runs a pass (see processDue) and notes in `pass` what it does. */
    private async runPass(pass: ArrivalPass, signal: AbortSignal | undefined): Promise<void> {
        signal?.throwIfAborted();
        const passMs = this.settings.passMs ?? PASS_MS;
        const startedAt = performance.now();
        const passStart = this.clock.now();
        pass.unknownKinds = await this.checkUnknownKinds(passStart);
        const skipIds = new Set(this.waitingRetries(passStart));
        const batchSize = this.settings.batchSize ?? DEFAULT_BATCH_SIZE;

        // Held back where their bases are involved, which the search can't tell: out of the
        // searches for the rest of the pass, or it would return them again before the others.
        // They come back as the next of an arrival applied meanwhile.
        const waitingIds = new Set<string>();
        const queue: Array<ScheduledArrival> = [];
        // Taken since the last one applied without being applied: not again until one is.
        let tried = new Set<string>();
        const enqueue = (arrivals: ReadonlyArray<ScheduledArrival>, followers = false) => {
            for (const arrival of arrivals) {
                const { id } = arrival;
                if (followers) {
                    waitingIds.delete(id);
                }
                if (
                    !skipIds.has(id) &&
                    !waitingIds.has(id) &&
                    !tried.has(id) &&
                    !queue.some((queued) => queued.id === id)
                ) {
                    queue.push(arrival);
                }
            }
        };

        for (;;) {
            signal?.throwIfAborted();
            const now = this.clock.now();
            enqueue(
                await this.unitOfWork.run(({ arrivals }) =>
                    arrivals.due({
                        now,
                        kinds: [...this.kinds.keys()],
                        skipIds: [...skipIds, ...waitingIds],
                        limit: batchSize,
                    })
                )
            );
            if (queue.length === 0) {
                return;
            }

            for (let taken = 0; taken < batchSize && queue.length > 0; taken++) {
                if (performance.now() - startedAt >= passMs) {
                    return;
                }
                signal?.throwIfAborted();
                const arrival = queue.shift()!;
                const next: Array<ScheduledArrival> = [];
                const outcome = await this.tryToProcess(arrival, next);
                if (typeof outcome === "object") {
                    pass.failures.push(outcome);
                    skipIds.add(arrival.id);
                    if (skipIds.size + waitingIds.size >= MAX_SKIPPED_IDS) {
                        return;
                    }
                    continue;
                }

                if (outcome !== "busy") {
                    this.retries.delete(arrival.id);
                }
                if (outcome === "applied") {
                    pass.applied += 1;
                    tried = new Set();
                    // The next of its bases and point, without looking through the whole list.
                    enqueue(next, true);
                } else if (outcome === "busy" || outcome === "waiting") {
                    if (skipIds.size + waitingIds.size >= MAX_SKIPPED_IDS) {
                        return;
                    }
                    (outcome === "busy" ? skipIds : waitingIds).add(arrival.id);
                } else {
                    tried.add(arrival.id);
                }
            }
        }
    }

    /**
     * Processes one arrival; a failure of its kind comes back as an ArrivalFailure. Once it is
     * applied, `next` gets the due arrivals that come next on its bases and point.
     */
    private async tryToProcess(
        arrival: ScheduledArrival,
        next: Array<ScheduledArrival>
    ): Promise<Outcome | ArrivalFailure> {
        // Set once the unit of work holds the work lock: a lock limit hit later is the arrival's own.
        let started = false;
        try {
            return await this.domainEvents.run(this.unitOfWork, (repositories, domainEvents) => {
                started = true;
                next.length = 0;
                return this.process(arrival.id, { ...repositories, domainEvents }, next);
            });
        } catch (error) {
            // Before the work started, or with the database out of reach, it is no arrival's
            // fault: the pass ends, and the next one tries again.
            if (error instanceof ServerBusy && (!started || !ARRIVAL_LIMITS.has(error.reason))) {
                throw error;
            }
            if (error instanceof ServerBusy && error.reason === "lock_limit") {
                return "busy";
            }

            // A kind that throws, or a time limit its work ran past: try it again later.
            return this.failed(arrival, error);
        }
    }

    /**
     * Reads the arrival, locks its bases and the points where they are involved, reads it again
     * under its own lock, and applies it if nothing earlier waits: settles its bases to its time,
     * lets its kind apply it, saves them and removes it, and puts the next ones of its bases and
     * point in `next`. Throws RetryWork when the bases it involves, or where, changed meanwhile.
     */
    private async process(
        id: string,
        repositories: ActionRepositories,
        next: Array<ScheduledArrival>
    ): Promise<Outcome> {
        const { arrivals, bases } = repositories;
        const wait = { waitMs: this.settings.lockWaitMs };

        const read = await arrivals.findById(id);
        if (!read) {
            return "gone";
        }
        const kind = this.kinds.get(read.kind);
        if (!kind) {
            return "unknown";
        }
        const baseIds = await involvedBaseIds(kind, read, repositories);
        const involvement = await this.involvementOf(read, baseIds, repositories);

        await bases.lockByIds(involvement.baseIds, wait);
        await arrivals.lockPoints(involvement.points, wait);
        const arrival = await arrivals.lockById(id);
        if (!arrival) {
            return "gone";
        }
        const baseIdsNow = await involvedBaseIds(kind, arrival, repositories);
        if (
            !samePlace(arrival, read) ||
            !sameIds(baseIdsNow, baseIds) ||
            !sameInvolvement(
                await this.involvementOf(arrival, baseIdsNow, repositories),
                involvement
            )
        ) {
            throw new RetryWork();
        }
        if (arrival.dueAt > this.clock.now()) {
            return "notDue";
        }
        // Only now: one added while this waited for the locks is committed by then.
        if (await arrivals.hasEarlier(arrival, involvement)) {
            return "waiting";
        }

        const settled = new Map<string, Base>();
        for (const baseId of baseIds) {
            const base = await bases.findById(baseId);
            if (!base) {
                throw new Error(`the base ${baseId} of arrival ${id} doesn't exist`);
            }
            settled.set(baseId, await settleBase(this.pack, repositories, base, arrival.dueAt));
        }
        const changed = await kind.apply({ arrival, bases: settled, repositories });
        for (const base of changed) {
            if (!settled.has(base.id)) {
                throw new Error(
                    `arrival ${id} changed the base ${base.id}, which it doesn't involve`
                );
            }
            settled.set(base.id, base);
        }
        for (const base of settled.values()) {
            await bases.update(await snapshotReportProfiles(this.pack, repositories, base));
        }
        await arrivals.remove(id);

        // One step into each index, so a base's chain is followed without searching the list.
        const points = arrival.point ? [arrival.point] : [];
        next.push(
            ...(await arrivals.overdueInvolving(
                { baseIds: arrival.baseIds, points },
                this.clock.now(),
                arrival.baseIds.length + points.length
            ))
        );

        return "applied";
    }

    /**
     * The bases to lock and the places to look at for an arrival: those it involves, the bases
     * and points where they are involved through any kind, and its own point.
     */
    private async involvementOf(
        arrival: ScheduledArrival,
        baseIds: ReadonlyArray<string>,
        repositories: ActionRepositories
    ): Promise<Involvement> {
        return mergeInvolvement(await involvementOf(this.kinds.values(), baseIds, repositories), {
            points: arrival.point ? [arrival.point] : [],
        });
    }

    private failed(arrival: ScheduledArrival, error: unknown): ArrivalFailure {
        const tries = (this.retries.get(arrival.id)?.tries ?? 0) + 1;
        const delayMs = Math.min(FIRST_RETRY_MS * 2 ** (tries - 1), LONGEST_RETRY_MS);
        const retryAt = addMilliseconds(this.clock.now(), delayMs);
        this.retries.set(arrival.id, { tries, retryAt });

        return { arrival, error, tries, retryAt };
    }

    /**
     * The failing arrivals whose next try isn't due yet. Forgets those whose try is long overdue:
     * they were applied or removed elsewhere, or are held back, and start over when they come back.
     */
    private waitingRetries(now: Date): Array<string> {
        const waiting: Array<string> = [];
        for (const [id, { retryAt }] of this.retries) {
            if (retryAt > now) {
                waiting.push(id);
            } else if (now.getTime() - retryAt.getTime() > LONGEST_RETRY_MS) {
                this.retries.delete(id);
            }
        }

        return waiting;
    }

    /** Due arrivals of kinds this server doesn't know, at most every UNKNOWN_KINDS_CHECK_MS. */
    private async checkUnknownKinds(now: Date): Promise<ArrivalPass["unknownKinds"]> {
        const last = this.lastUnknownCheck;
        if (last && last <= now && now.getTime() - last.getTime() < UNKNOWN_KINDS_CHECK_MS) {
            return [];
        }

        const unknown = await this.unitOfWork.run(({ arrivals }) =>
            arrivals.dueOfOtherKinds(now, [...this.kinds.keys()])
        );
        this.lastUnknownCheck = now;
        return unknown;
    }
}

/** The bases an arrival involves: those it lists, and those its kind adds, ascending and once. */
async function involvedBaseIds(
    kind: ArrivalKind,
    arrival: ScheduledArrival,
    repositories: ActionRepositories
): Promise<Array<string>> {
    const others = (await kind.otherBaseIds?.(arrival, repositories)) ?? [];
    return [...new Set([...arrival.baseIds, ...others])].toSorted();
}

/** Whether the locks planned for `read` still cover `current`. */
function samePlace(current: ScheduledArrival, read: ScheduledArrival): boolean {
    return (
        current.kind === read.kind &&
        current.point?.worldId === read.point?.worldId &&
        current.point?.pointId === read.point?.pointId &&
        sameIds(current.baseIds, read.baseIds)
    );
}

/** Whether both hold the same ids, whatever their order. */
function sameIds(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
    const set = new Set(left);
    return set.size === new Set(right).size && right.every((id) => set.has(id));
}
