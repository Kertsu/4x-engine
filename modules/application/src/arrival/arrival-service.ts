import {
    addMilliseconds,
    ArrivalErrors,
    ArrivalPending,
    compareScheduledArrivals,
    endOf,
    failureGroup,
    isResting,
    LONGEST_RETRY_MS,
    MAX_TRIES,
    MS_PER_SECOND,
    mergeInvolvement,
    restingRetryMs,
    RetryWork,
    sameInvolvement,
    ServerBusy,
    type ArrivalPageQuery,
    type ArrivalPlace,
    type ArrivalTries,
    type Base,
    type BusyReason,
    type Clock,
    type ContentPack,
    type Involvement,
    type ListedArrival,
    type ScheduledArrival,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ActionRepositories } from "../action/player-actions.js";
import { settleBase } from "../base/base-settlement.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import { snapshotReportProfiles } from "../report/report-profiles.js";
import { ArrivalGuard, CatchUpNeeded } from "./arrival-guard.js";
import { involvementOf } from "./arrival-involvement.js";
import type { ArrivalKind } from "./arrival-kinds.js";
import { toArrivalCursor, toArrivalView, type ArrivalPageView } from "./arrival-view.js";

/**
 * How long a server waits for the locks of an arrival's bases and map point, unless the ordinary
 * limit on a lock is shorter. A player's action holds them for milliseconds, as a rule.
 */
export const ARRIVAL_LOCK_WAIT_MS = 500;

/**
 * The limits an arrival hits by itself once its work started: waiting for its locks, which leaves
 * it for the next pass, and a query, its transaction or an idle moment taking too long (also a
 * query an operator cancelled), which is noted as its failure but never counts as a try: it may
 * be the database's fault as well as its own. Other reasons are the database's, and end the pass.
 */
const ARRIVAL_LIMITS: ReadonlySet<BusyReason> = new Set([
    "lock_limit",
    "query_limit",
    "transaction_limit",
    "idle_transaction_limit",
]);

/**
 * How many arrivals one pass leaves out of its searches at most, because they were busy or held
 * back. A pass that has left out this many ends, and the next one starts with none left out:
 * the list goes with each search, so it is kept short.
 */
const MAX_SKIPPED_IDS = 1_000;

/** How many due arrivals one query takes. */
const DEFAULT_BATCH_SIZE = 100;

/**
 * How long a pass goes on at most, besides the arrival in progress: what it did is logged when it
 * ends, and what it left out comes back with the next one. A steady stream of arrivals would keep
 * it going for as long as it lasts.
 */
export const PASS_MS = 10 * MS_PER_SECOND;

/**
 * How many tries of arrivals that failed before a pass makes at most between two searches for
 * those that never failed, and after how long it starts no further one: an arrival that never
 * failed waits for at most one such slice, about 250 ms, or one try that runs long. It is also how
 * far ahead the time of tries that fail again is saved up (see RetryCredit), and how long a queue's
 * turn goes on while its tries are applied (see noteRetry).
 */
export const RETRY_SLICE_TRIES = 20;
export const RETRY_SLICE_MS = 250;

/**
 * How long tries that fail again may take on one credit, against the time that passes otherwise: a
 * third, so a quarter of a server's time; in tries, a slice is a third of a batch of those that
 * never failed while they keep coming (and at least one).
 */
const RETRY_SHARE = 1 / 3;

/**
 * How long a batch of those that never failed goes on, besides the last of them, before a slice of
 * those that failed: slow ones could otherwise hold those up for a batch of any length.
 */
const BATCH_MS = 2 * MS_PER_SECOND;

/**
 * How long after a wake-up of a kind's resting arrivals the next one may come, at the soonest: a
 * broken kind that applies one now and then wakes them at most this often.
 */
export const WAKE_GAP_MS = 30 * MS_PER_SECOND;

/** How often a server looks for due arrivals of kinds it doesn't know, and warns of them. */
export const UNKNOWN_KINDS_CHECK_MS = 60 * MS_PER_SECOND;

/** How long after its first failure an arrival is tried again; it doubles with each try. */
const FIRST_RETRY_MS = MS_PER_SECOND;

/** More doublings than LONGEST_RETRY_MS needs, so that a count of many failures stays finite. */
const MAX_DOUBLINGS = 16;

/**
 * How soon after the try that decided it an arrival is ended, at most. A server that stopped, or
 * anything else that came between, leaves it to be tried again first.
 */
export const ENDS_WITHIN_MS = 5 * MS_PER_SECOND;

/**
 * How many different arrivals of one kind failing at the same time mean that the kind is broken,
 * not the arrivals: then its kind is paused. Their failures count as no try, so none of them is
 * ended. Each still backs off as ever for its first MAX_TRIES failures; one that has failed that
 * often rests: it is tried again about every RESTING_RETRY_MS. Its other arrivals are tried as
 * ever, and before those that failed (see processDue). When the kind works again, its resting
 * arrivals are woken (see wake), so after a fix they follow within seconds.
 */
export const PAUSE_AT_FAILING = 3;

/**
 * How long a pause holds after it was last in force, also when its arrivals are applied
 * meanwhile: during a deploy that fixes a kind, servers with the old code still fail its arrivals,
 * and their failures alone must not end them.
 */
export const PAUSE_HOLD_MS = 15 * 60 * MS_PER_SECOND;

/**
 * How long an arrival keeps running past time limits before it is logged, once, for an operator
 * to look at: it is never ended for it, and holds its bases meanwhile.
 */
export const STUCK_AFTER_MS = 5 * 60 * MS_PER_SECOND;

/**
 * How many arrivals one request processes to catch its bases up, and how often it starts its work
 * again for them, before it answers `ARRIVAL_PENDING`. What it processed stays processed.
 */
export const CATCH_UP_LIMIT = 50;

/** How many arrivals a page for operators holds. */
const ARRIVAL_PAGE_SIZE = 50;

/** When a request that met a kind this server doesn't know is told to try again. */
const UNKNOWN_KIND_RETRY_SECONDS = 5;

/**
 * The longest a request is told to wait before it tries again for a failing arrival: a resting one
 * may be minutes away, and its kind may be woken sooner.
 */
export const MAX_RETRY_AFTER_SECONDS = LONGEST_RETRY_MS / MS_PER_SECOND;

/** When a request that met a temporary failure or its catch-up limit is told to try again. */
const SOON_RETRY_SECONDS = 1;

/** How the service waits for locks and reads the list. */
export type ArrivalSettings = {
    /**
     * How long the worker waits for the locks of an arrival's bases and map point. Then it is left
     * for the next pass, and the others go on: a player's long action can't hold up unrelated
     * arrivals. Without it, as long as for any lock, as a request catching up does.
     */
    lockWaitMs?: number;
    /** How many due arrivals one query takes; default 100. */
    batchSize?: number;
    /** How long a pass goes on at most, besides the arrival in progress; default PASS_MS. */
    passMs?: number;
    /**
     * Whether an error is a database problem that passes by itself (see isTemporaryDatabaseError
     * in persistence), such as a deadlock: no try. `SERVER_BUSY` is decided by ARRIVAL_LIMITS.
     */
    isTemporary?: (error: unknown) => boolean;
};

/** A try of an arrival that failed, saved with it, and when it is tried again. */
export type ArrivalFailure = {
    arrival: ScheduledArrival;
    error: unknown;
    /** How many of its failures counted as tries, on any server, with this one. */
    tries: number;
    failedAt: Date;
    /** When it first failed. */
    failingSince: Date;
    retryAt: Date;
    /** Whether this was a try to end it safely, which failed too. */
    ending: boolean;
    /** Whether it ran past a time limit: never a try. */
    timedOut: boolean;
    /** Whether it counted as a try: not a time limit, nor a failure while its kind is paused. */
    counted: boolean;
    /**
     * Whether it rests, about RESTING_RETRY_MS: its kind is paused, and its kind has failed it
     * MAX_TRIES times, so it would be ended if its kind weren't paused.
     */
    resting: boolean;
    /** Whether it is ended at once, in this pass, because this was its last try. */
    endsNext: boolean;
    /**
     * Whether it has run past time limits for STUCK_AFTER_MS with this failure, for the first time:
     * an operator should look at it. Once for each arrival, on any server.
     */
    stuck: boolean;
};

/** What a pass did, for the log. */
export type ArrivalPass = {
    applied: number;
    /** Arrivals ended safely in this pass after failing too often. */
    ended: Array<ScheduledArrival>;
    /** Arrivals whose kind failed in this pass. They are tried again later, more and more rarely. */
    failures: Array<ArrivalFailure>;
    /** Kinds whose arrivals fail too often to be the arrivals' fault: none is ended. */
    paused: Array<{ kind: string; failing: number }>;
    /** Arrivals left for later after a database problem that passes by itself: no try. */
    delayed: Array<{ arrival: ScheduledArrival; error: unknown }>;
    /** Due arrivals of kinds this server doesn't know, when it looked for them in this pass. */
    unknownKinds: Array<{ kind: string; count: number }>;
    /**
     * Kinds whose resting arrivals were woken in this pass, how many, and why: one of the kind's
     * that had failed was applied while it is paused, or the kind's pause ran out.
     */
    woken: Array<{ kind: string; count: number; why: WakeReason }>;
};

/** Why a kind's resting arrivals are woken: it works again, or its pause ran out. */
export type WakeReason = "applied" | "pauseEnded";

/** What processing one arrival came to. */
type Outcome =
    /** Applied, saved and removed. */
    | { type: "applied" }
    /** Ended safely and taken off the list, after failing too often or by an operator. */
    | { type: "ended" }
    /** Removed by someone else meanwhile: applied, ended or recalled. */
    | { type: "gone" }
    /** Moved to a later time meanwhile. */
    | { type: "notDue" }
    /** An earlier arrival involving its bases or map point has to go first: `blocker`, if known. */
    | { type: "waiting"; blocker: ListedArrival | null }
    /** Its kind isn't one this server knows. */
    | { type: "unknown"; kind: string }
    /** Its locks weren't free within `lockWaitMs`. */
    | { type: "busy" }
    /** It failed before, and its next try isn't due yet. */
    | { type: "retryLater"; retryAt: Date }
    /** A database problem that passes by itself: no try. */
    | { type: "temporary"; error: unknown }
    /** Its kind failed, and the try is saved. */
    | { type: "failed"; failure: ArrivalFailure };

/** What a try of one arrival is for. */
type Purpose =
    /**
     * To apply it when its time has come: by the worker, or by a request catching up. Only the
     * worker tries a failing arrival again: a request leaves it to the worker and answers at once,
     * so it doesn't wait for a try that may run past a time limit again.
     */
    | { type: "apply"; dueBy: () => Date; retriesFailing: boolean }
    /** To end it safely, by the worker right after the try that decided so (see mayEnd). */
    | { type: "end"; ending: Ending }
    /** To end it by an operator's hand. */
    | { type: "cancel" };

/** What one try found out besides its outcome, also when it threw. */
type Trace = {
    /** The due arrivals that come next on its bases and point, once it was applied. */
    next: Array<ListedArrival>;
    /** Its failures so far, when it was last read: to note a failure only once (see recordFailure). */
    failure: ArrivalTries | null;
    /** Whether it was being ended safely. */
    ending: boolean;
    /** How many arrivals of its kind were failing, when its kind was paused. */
    pausedWith: number | null;
    /**
     * Whether applying it showed that its kind works again: it rested (see isResting), or its
     * kind failed it while the kind is paused. Then the kind's resting arrivals are woken.
     */
    wakes: boolean;
    /** The kind whose own code (`apply` or `end`) was running, also when that threw. */
    inKind: string | null;
};

/** The failure that decided to end an arrival: its ending must follow it, and nothing else. */
type Ending = Pick<ArrivalTries, "tries" | "failedAt">;

/**
 * How long, in milliseconds, tries on this server of arrivals that failed before may still fail:
 * it grows by a third of the time that passes otherwise (RETRY_SHARE), up to RETRY_SLICE_MS, and
 * each such try that fails again spends what it took. Nothing else spends it: not the first try of
 * an arrival, nor one that is applied, busy, held back or gone.
 *
 * Such a try starts only while there is some left, so it is never further below 0 than one try
 * took (and its safe ending, if that fails too), which the time limits of a transaction bound:
 * three times as long pays it back.
 *
 * It grows by the server's clock: one that jumps ahead adds RETRY_SLICE_MS at most, and one that
 * goes back nothing.
 */
class RetryCredit {
    private ms = RETRY_SLICE_MS;
    /** When it last grew or was spent; null before then. */
    private at: number | null = null;

    left(now: Date): number {
        const passedMs = Math.max(0, now.getTime() - (this.at ?? now.getTime()));
        this.ms = Math.min(this.ms + passedMs * RETRY_SHARE, RETRY_SLICE_MS);
        this.at = now.getTime();
        return this.ms;
    }

    /** Spends what a try took, which adds nothing itself. */
    spend(tookMs: number, now: Date): void {
        this.ms -= tookMs;
        this.at = now.getTime();
    }
}

/**
 * Processes due arrivals on time, each in a transaction of its own, oldest first, so that what
 * players share happens once, in the decided order (see compareScheduledArrivals), whether anyone
 * reads it or not. Every server runs it; they share the work through the locks. Requests use it
 * too, to catch their bases up (see catchUp).
 *
 * An arrival waits while an earlier one involving one of its bases or its map point is still on the
 * list, and unrelated ones go on meanwhile. One of a kind this server doesn't know stays for a
 * server that does. One whose kind fails is tried again, ever more rarely, and ended safely after
 * MAX_TRIES, unless PAUSE_AT_FAILING arrivals of its kind fail at once; one that runs past a time
 * limit is tried again for as long as it takes. Its tries are saved with it, so every server
 * counts them together. Until it is applied or ended it holds back the later arrivals of its bases
 * and map point, and nothing else.
 */
export class ArrivalService {
    private readonly kinds: ReadonlyMap<string, ArrivalKind>;
    /** When this server last looked for kinds it doesn't know, by its clock. */
    private lastUnknownCheck: Date | null = null;
    /** What tries that fail again may still spend on this server, by creditOf. */
    private readonly retryCredits = new Map<string, RetryCredit>();
    /**
     * The line of the queues of failed arrivals (see queueOf) with one to try, first to last, and
     * how long the turn of each has taken so far (see nextRetry).
     */
    private readonly retryLine = new Map<string, number>();
    /** Whether the last try was of one that ran past a time limit (see nextRetry). */
    private lastTryWasSlow = false;
    /**
     * How many that never failed were taken since the last slice of failed ones, also in the pass
     * before: one that ended in between owes them their slice, and the next one starts with it.
     */
    private takenSinceSlice = 0;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        /** The worker's: a lane of its own, so no other background work holds it up. */
        private readonly unitOfWork: UnitOfWork,
        /** Where the kinds publish their domain events: the server's, with its listeners. */
        private readonly domainEvents: DomainEventBus,
        kinds: ReadonlyArray<ArrivalKind>,
        private readonly settings: ArrivalSettings = {}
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
     * Those that never failed come first: after each batch of them, the pass tries one slice of
     * those that failed before and whose next try has come, at most RETRY_SLICE_TRIES, and while
     * those that never failed keep coming, at most a third of the batch before it. The queues they
     * wait in (each kind's, by how they failed) take turns at it (see nextRetry).
     *
     * The order per base and per map point stays as it is: an arrival behind a failing one waits
     * for it. First the pass wakes the resting arrivals of kinds whose pause ran out, and after
     * applying one of a paused kind that its kind had failed, or one that rested, those of its
     * kind (see wake).
     *
     * It returns after PASS_MS at the latest, besides the arrival in progress, and the next pass
     * goes on. `report` gets what it did when it ends, also when it throws.
     *
     * Throws `SERVER_BUSY` when the database can't be reached or a limit was hit outside an
     * arrival's own locks; the arrivals not yet processed wait for the next pass.
     */
    async processDue({
        signal,
        report,
    }: { signal?: AbortSignal; report?: (pass: ArrivalPass) => void } = {}): Promise<ArrivalPass> {
        const pass: ArrivalPass = {
            applied: 0,
            ended: [],
            failures: [],
            paused: [],
            delayed: [],
            unknownKinds: [],
            woken: [],
        };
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
        pass.unknownKinds = await this.checkUnknownKinds(this.clock.now());
        for (const kind of await this.unitOfWork.run(({ arrivals }) =>
            arrivals.endedPauses(this.clock.now())
        )) {
            await this.wake(kind, "pauseEnded", pass);
        }
        // Left alone for the rest of the pass.
        const skipIds = new Set<string>();
        const batchSize = this.settings.batchSize ?? DEFAULT_BATCH_SIZE;
        const apply: Purpose = {
            type: "apply",
            dueBy: () => this.clock.now(),
            retriesFailing: true,
        };

        // Held back where their bases are involved, which the search can't tell: out of the
        // searches for the rest of the pass, or it would return them again before the others.
        // They come back as the next of an arrival applied meanwhile.
        const waitingIds = new Set<string>();
        // By the arrival that held them back, when known: they come back once it is processed.
        const waitingFor = new Map<string, Array<ListedArrival>>();
        const queue: Array<ListedArrival> = [];
        // Taken since the last one applied without being applied: not again until one is.
        let tried = new Set<string>();
        // Those that never failed: one that failed is found by the search for its next try.
        const enqueue = (arrivals: ReadonlyArray<ListedArrival>, followers = false) => {
            for (const arrival of arrivals) {
                const { id } = arrival;
                if (followers) {
                    waitingIds.delete(id);
                }
                if (
                    !arrival.failure &&
                    !skipIds.has(id) &&
                    !waitingIds.has(id) &&
                    !tried.has(id) &&
                    !queue.some((queued) => queued.id === id)
                ) {
                    queue.push(arrival);
                }
            }
        };

        const tryOne = async (arrival: ListedArrival, ending: Ending | null = null) => {
            signal?.throwIfAborted();
            const trace = newTrace(arrival);
            const started = performance.now();
            let outcome: Outcome | null = null;
            try {
                outcome = await this.tryToProcess(
                    arrival,
                    ending ? { type: "end", ending } : apply,
                    trace
                );
            } finally {
                // However the try ends, also when it throws and ends the pass.
                if (arrival.failure) {
                    this.noteRetry(arrival, outcome?.type ?? null, performance.now() - started);
                }
            }
            if (trace.pausedWith !== null) {
                notePaused(pass, arrival.kind, trace.pausedWith);
            }

            switch (outcome.type) {
                case "applied":
                case "ended":
                    if (outcome.type === "applied") {
                        pass.applied += 1;
                    } else {
                        pass.ended.push(arrival);
                    }
                    tried = new Set();
                    // The next of its bases and point, without looking through the whole list,
                    // and those it held back through the places where their bases are involved.
                    enqueue([...trace.next, ...(waitingFor.get(arrival.id) ?? [])], true);
                    waitingFor.delete(arrival.id);
                    if (outcome.type === "applied" && trace.wakes) {
                        // Its kind works again: the others resting needn't wait for their rest.
                        await this.wake(arrival.kind, "applied", pass);
                    }
                    break;
                case "failed":
                    pass.failures.push(outcome.failure);
                    if (outcome.failure.endsNext) {
                        // Its last try failed just now: its ending comes next, or not at all.
                        await tryOne(arrival, outcome.failure);
                    } else {
                        // It comes back at its next try, if this pass is still going then.
                        tried.add(arrival.id);
                    }
                    break;
                case "temporary":
                    pass.delayed.push({ arrival, error: outcome.error });
                    skipIds.add(arrival.id);
                    break;
                case "busy":
                    skipIds.add(arrival.id);
                    break;
                case "waiting":
                    waitingIds.add(arrival.id);
                    if (outcome.blocker) {
                        const { id } = outcome.blocker;
                        waitingFor.set(id, [...(waitingFor.get(id) ?? []), arrival]);
                    }
                    break;
                default:
                    tried.add(arrival.id);
            }
        };
        /** Tries one; false when the pass has had its time or left out as many as it may, and ends. */
        const take = async (arrival: ListedArrival) => {
            await tryOne(arrival);
            return (
                performance.now() - startedAt < passMs &&
                skipIds.size + waitingIds.size < MAX_SKIPPED_IDS
            );
        };

        // Taken since the last search for those that never failed.
        let searchedAgo = 0;
        for (;;) {
            signal?.throwIfAborted();
            if (queue.length === 0 || searchedAgo >= batchSize) {
                const query = {
                    now: this.clock.now(),
                    kinds: [...this.kinds.keys()],
                    skipIds: [...skipIds, ...waitingIds],
                    limit: batchSize,
                };
                enqueue(await this.unitOfWork.run(({ arrivals }) => arrivals.due(query)));
                searchedAgo = 0;
            }
            // Not if the pass before ended before its slice: that comes first.
            if (this.takenSinceSlice === 0) {
                const batchStarted = performance.now();
                while (
                    queue.length > 0 &&
                    searchedAgo < batchSize &&
                    performance.now() - batchStarted < BATCH_MS
                ) {
                    searchedAgo += 1;
                    this.takenSinceSlice += 1;
                    if (!(await take(queue.shift()!))) {
                        return;
                    }
                }
            }

            // Then a slice of those that failed: as many as nothing else waits for, a share of the
            // batch while others keep coming.
            const batch = this.takenSinceSlice;
            const sliceTries =
                batch > 0
                    ? Math.max(1, Math.min(RETRY_SLICE_TRIES, Math.floor(batch * RETRY_SHARE)))
                    : RETRY_SLICE_TRIES;
            const retries = await this.dueRetries([...skipIds, ...waitingIds, ...tried]);
            this.takenSinceSlice = 0;
            const sliceStarted = performance.now();
            let slice = 0;
            while (slice < sliceTries && performance.now() - sliceStarted < RETRY_SLICE_MS) {
                const arrival = this.nextRetry(retries);
                if (!arrival) {
                    break;
                }
                slice += 1;
                if (!(await take(arrival))) {
                    return;
                }
            }
            if (batch === 0 && slice === 0 && queue.length === 0) {
                return;
            }
        }
    }

    /**
     * Those that failed before and whose next try has come: the first RETRY_SLICE_TRIES of each
     * queue. Of those their kind failed, it starts anywhere among them, so that servers that search
     * at the same time don't go along the same ones side by side, each trying what the other does.
     */
    private async dueRetries(
        skipIds: ReadonlyArray<string>
    ): Promise<Map<string, Array<ListedArrival>>> {
        const query = {
            now: this.clock.now(),
            kinds: [...this.kinds.keys()],
            skipIds,
            limit: RETRY_SLICE_TRIES,
        };
        const found = await this.unitOfWork.run(({ arrivals }) => arrivals.dueRetries(query));

        const queues = new Map<string, Array<ListedArrival>>();
        for (const arrival of found) {
            const queue = queueOf(arrival);
            queues.set(queue, [...(queues.get(queue) ?? []), arrival]);
        }
        for (const [queue, due] of queues) {
            if (!isSlow(due[0])) {
                const from = Math.floor(Math.random() * due.length);
                queues.set(queue, [...due.slice(from), ...due.slice(0, from)]);
            }
        }
        return queues;
    }

    /**
     * Takes the next one to try out of `queues`: of the first queue in line whose credit isn't
     * spent. A queue joins the line at its end when it has one to try, leaves it when it has none,
     * and keeps its place in between, also while its credit is spent, until its turn is over (see
     * noteRetry). So of the queues that share a credit, none has two turns while another waits for
     * one.
     *
     * After a try of one that ran past a time limit, which may take that long again, it is the
     * turn of the first queue of those that didn't, if any.
     */
    private nextRetry(queues: ReadonlyMap<string, Array<ListedArrival>>): ListedArrival | null {
        const now = this.clock.now();
        for (const queue of this.retryLine.keys()) {
            if (!queues.get(queue)?.length) {
                this.retryLine.delete(queue);
            }
        }
        for (const [queue, { length }] of queues) {
            if (length > 0) {
                this.retryLine.set(queue, this.retryLine.get(queue) ?? 0);
            }
        }

        const ready = [...this.retryLine.keys()]
            .map((queue) => queues.get(queue)!)
            .filter(([first]) => this.creditOf(first).left(now) > 0);
        const next =
            (this.lastTryWasSlow ? ready.find(([first]) => !isSlow(first)) : undefined) ?? ready[0];
        if (!next) {
            return null;
        }

        this.lastTryWasSlow = isSlow(next[0]);
        return next.shift()!;
    }

    /**
     * Notes what a try of one that had failed before came to, or null if it threw. If it failed
     * again, it spends its queue's credit. The queue's turn is over, and it goes to the end of the
     * line, unless the try was applied and the turn has taken less than RETRY_SLICE_MS: so those
     * that work don't wait for a turn each.
     */
    private noteRetry(arrival: ListedArrival, outcome: Outcome["type"] | null, tookMs: number) {
        if (outcome === "failed") {
            this.creditOf(arrival).spend(tookMs, this.clock.now());
        }

        const queue = queueOf(arrival);
        const turnMs = (this.retryLine.get(queue) ?? 0) + tookMs;
        const goesOn = outcome === "applied" && turnMs < RETRY_SLICE_MS;
        if (!goesOn) {
            this.retryLine.delete(queue);
        }
        this.retryLine.set(queue, goesOn ? turnMs : 0);
    }

    /**
     * What tries of these that fail again spend. Those that ran past a time limit share one credit
     * for all kinds, so that however many kinds do, their long tries take no more of a server's
     * time; only those that have for long have one of their own, so they hold up no others. The
     * failures of a kind's own code are charged to that kind alone.
     */
    private creditOf(arrival: ListedArrival): RetryCredit {
        const slow = arrival.failure?.group === "slowForLong" ? "slowForLong" : "slow";
        const key = isSlow(arrival) ? slow : queueOf(arrival);
        const credit = this.retryCredits.get(key) ?? new RetryCredit();
        this.retryCredits.set(key, credit);
        return credit;
    }

    /**
     * Processes the arrivals that involve these bases (see involvementOf) and come before
     * `before`, or are due by this server's clock, first to last, each in a transaction of its own,
     * and those that hold them back first, until none is left. One may add another, which is
     * processed too if it is due. `budget` is what the request may still process.
     *
     * Throws `ARRIVAL_PENDING` when one can't be processed now (it fails and waits for its next
     * try, its kind is one this server doesn't know, or a database problem that passes by itself
     * stopped it) or the budget is spent; what it processed stays processed. Throws `SERVER_BUSY`
     * as any unit of work does, also when the locks of an arrival weren't free in time.
     */
    async catchUp(
        baseIds: ReadonlyArray<string>,
        before: ArrivalPlace,
        budget: { left: number }
    ): Promise<void> {
        const dueBy = () => later(this.clock.now(), before.dueAt);
        for (;;) {
            const [first] = await this.unitOfWork.run(async (repositories) =>
                repositories.arrivals.overdueInvolving(
                    await involvementOf(this.kinds.values(), baseIds, repositories),
                    endOf(dueBy()),
                    1
                )
            );
            if (!first) {
                return;
            }

            await this.catchUpTo(first, { type: "apply", dueBy, retriesFailing: false }, budget);
        }
    }

    /**
     * Ends the arrival safely now, by an operator's hand (see ArrivalKind.end), as it would be
     * after failing too often, and keeps it among the ended ones. Waits for its locks as long as
     * for any lock, so one being applied meanwhile is gone by then.
     *
     * Throws `ARRIVAL_NOT_FOUND` when it isn't on the list, `ARRIVAL_NOT_DUE` before its time,
     * `ARRIVAL_WAITING` while an earlier one involving its bases or point is on the list,
     * `ARRIVAL_KIND_UNKNOWN` for a kind this server doesn't know, and `ARRIVAL_END_FAILED` when
     * its kind's `end` throws, other than a time limit or a database problem that passes by
     * itself: nothing changes then. There is no ending without the kind's own.
     */
    async cancel(id: string): Promise<void> {
        const trace: Trace = { ...newTrace(null), ending: true };
        const outcome = await this.domainEvents
            .run(this.unitOfWork, (repositories, domainEvents) =>
                this.process(id, { ...repositories, domainEvents }, { type: "cancel" }, trace)
            )
            .catch((error: unknown): Outcome => {
                // Its kind read a base that has an earlier arrival to process first.
                if (error instanceof CatchUpNeeded) {
                    return { type: "waiting", blocker: error.first };
                }
                if (
                    trace.inKind !== null &&
                    !(error instanceof ServerBusy) &&
                    !this.settings.isTemporary?.(error)
                ) {
                    throw ArrivalErrors.ARRIVAL_END_FAILED(
                        `its kind "${trace.inKind}" failed to end it safely: ${describe(error)}. ` +
                            "Nothing changed: fix the kind's ending, deploy it, and cancel again"
                    );
                }
                throw error;
            });

        switch (outcome.type) {
            case "ended":
                return;
            case "gone":
                throw ArrivalErrors.ARRIVAL_NOT_FOUND("the arrival is no longer on the list");
            case "notDue":
                throw ArrivalErrors.ARRIVAL_NOT_DUE("the arrival isn't due yet");
            case "waiting":
                throw ArrivalErrors.ARRIVAL_WAITING(
                    `an earlier arrival has to go first${outcome.blocker ? `: ${outcome.blocker.id}` : ""}`
                );
            case "unknown":
                throw ArrivalErrors.ARRIVAL_KIND_UNKNOWN(
                    `this server doesn't know its kind "${outcome.kind}": deploy a version that ` +
                        "knows it again, and cancel it there, or let it be applied"
                );
            default:
                throw new Error(`cancelling arrival ${id} came to ${outcome.type}`);
        }
    }

    /**
     * A page of arrivals for operators, by due time, then stage and id: those still on the list,
     * or with `failed` those failing and those ended safely (see ArrivalRepository.page).
     */
    async list({
        failed,
        after,
    }: Pick<ArrivalPageQuery, "failed" | "after">): Promise<ArrivalPageView> {
        const found = await this.unitOfWork.run(({ arrivals }) =>
            arrivals.page({ failed, after, limit: ARRIVAL_PAGE_SIZE + 1 })
        );
        const page = found.slice(0, ARRIVAL_PAGE_SIZE);

        return {
            arrivals: page.map(toArrivalView),
            next: found.length > page.length ? toArrivalCursor(page.at(-1)!) : null,
        };
    }

    /**
     * Processes `target`, and first the earlier arrivals that hold it back, and those that hold
     * them back, each one earlier than the last, so it ends.
     */
    private async catchUpTo(
        target: ListedArrival,
        purpose: Purpose,
        budget: { left: number }
    ): Promise<void> {
        const stack = [target];
        while (stack.length > 0) {
            if (budget.left <= 0) {
                throw new ArrivalPending(
                    SOON_RETRY_SECONDS,
                    "this request has processed as many overdue arrivals as it may; try again"
                );
            }
            budget.left -= 1;

            const arrival = stack.at(-1)!;
            const outcome = await this.tryToProcess(arrival, purpose, newTrace(arrival));
            const pending = (retryAfterSeconds: number, reason?: string, cause?: unknown) =>
                Object.assign(new ArrivalPending(retryAfterSeconds, reason, cause), {
                    arrivalId: arrival.id,
                });
            switch (outcome.type) {
                case "applied":
                case "ended":
                case "gone":
                case "notDue":
                    stack.pop();
                    break;
                case "waiting": {
                    const { blocker } = outcome;
                    // Each one is earlier than the one it holds back, so this can't go round.
                    if (blocker && compareScheduledArrivals(blocker, arrival) < 0) {
                        stack.push(blocker);
                    }
                    break;
                }
                case "retryLater":
                    throw pending(
                        retryAfter(this.clock.now(), outcome.retryAt),
                        `arrival ${arrival.id} is failing; the worker tries it again`
                    );
                case "failed":
                    throw pending(
                        retryAfter(this.clock.now(), outcome.failure.retryAt),
                        `arrival ${arrival.id} failed and waits for its next try`,
                        outcome.failure.error
                    );
                case "unknown":
                    throw pending(
                        UNKNOWN_KIND_RETRY_SECONDS,
                        `arrival ${arrival.id} is of a kind this server doesn't know`
                    );
                case "temporary":
                    throw pending(
                        SOON_RETRY_SECONDS,
                        `arrival ${arrival.id} met a database problem`,
                        outcome.error
                    );
                case "busy":
                    throw pending(SOON_RETRY_SECONDS);
            }
        }
    }

    /**
     * Processes one arrival in a unit of work of its own. A failure of its kind is saved with it,
     * and a database problem that passes by itself comes back as `temporary`.
     */
    private async tryToProcess(
        arrival: ListedArrival,
        purpose: Purpose,
        trace: Trace
    ): Promise<Outcome> {
        // Set once the unit of work holds the work lock: a lock limit hit later is the arrival's own.
        let started = false;
        try {
            return await this.domainEvents.run(this.unitOfWork, (repositories, domainEvents) => {
                started = true;
                trace.next.length = 0;
                return this.process(arrival.id, { ...repositories, domainEvents }, purpose, trace);
            });
        } catch (error) {
            if (error instanceof CatchUpNeeded) {
                // Its kind read a base that has an earlier arrival to process first.
                return { type: "waiting", blocker: error.first };
            }
            // Before the work started, or with the database out of reach, it is no arrival's
            // fault: the pass ends, and the next one tries again.
            if (error instanceof ServerBusy && (!started || !ARRIVAL_LIMITS.has(error.reason))) {
                throw error;
            }
            if (error instanceof ServerBusy && error.reason === "lock_limit") {
                // A request catching up waited as long as for any lock: it gets SERVER_BUSY.
                if (this.settings.lockWaitMs === undefined) {
                    throw error;
                }
                return { type: "busy" };
            }
            // A deadlock, a serialisation failure, a commit whose connection was lost: no try.
            if (!(error instanceof ServerBusy) && this.settings.isTemporary?.(error)) {
                return { type: "temporary", error };
            }

            // A kind that throws, or a time limit its work ran past: noted, and tried again later.
            return { type: "failed", failure: await this.failed(arrival, error, trace) };
        }
    }

    /**
     * Reads the arrival, locks its bases and the points where they are involved, reads it again
     * under its own lock, and processes it if nothing earlier waits: settles its bases to its
     * time, lets its kind apply it (or end it: right after the try that decided so, or by an
     * operator's hand), saves them and takes it off the list, and puts the next ones of its bases
     * and point in `trace.next`. Throws RetryWork when the bases it involves, or where, changed
     * meanwhile.
     */
    private async process(
        id: string,
        repositories: ActionRepositories,
        purpose: Purpose,
        trace: Trace
    ): Promise<Outcome> {
        const { arrivals, bases, events } = repositories;
        const { lockWaitMs } = this.settings;
        // An operator waits as long as for any lock.
        const wait =
            purpose.type !== "cancel" && lockWaitMs !== undefined
                ? { waitMs: lockWaitMs }
                : undefined;

        const read = await arrivals.findById(id);
        if (!read) {
            return { type: "gone" };
        }
        trace.failure = read.failure;
        const kind = this.kinds.get(read.kind);
        if (!kind) {
            return { type: "unknown", kind: read.kind };
        }
        const { retryAt } = read;
        if (purpose.type === "apply" && failingNow(read, purpose, this.clock.now())) {
            return { type: "retryLater", retryAt: retryAt ?? this.clock.now() };
        }
        const baseIds = await involvedBaseIds(kind, read, repositories);
        const involvement = await this.involvementOf(read, baseIds, repositories);

        await bases.lockByIds(involvement.baseIds, wait);
        await arrivals.lockPoints(involvement.points, wait);
        if (wait) {
            events.limitSnapshotWait(wait);
        }
        const arrival = await arrivals.lockById(id);
        if (!arrival) {
            return { type: "gone" };
        }
        trace.failure = arrival.failure;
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
        const now = this.clock.now();
        if (arrival.dueAt > (purpose.type === "apply" ? later(now, purpose.dueBy()) : now)) {
            return { type: "notDue" };
        }
        const retryAtNow = arrival.retryAt;
        if (purpose.type === "apply" && failingNow(arrival, purpose, now)) {
            return { type: "retryLater", retryAt: retryAtNow ?? now };
        }
        // Only now: one added while this waited for the locks is committed by then.
        if (await arrivals.hasEarlier(arrival, involvement)) {
            const [blocker] = await arrivals.overdueInvolving(involvement, arrival, 1);
            return { type: "waiting", blocker: blocker ?? null };
        }

        if (purpose.type === "end") {
            if (!(await this.mayEnd(arrival, purpose.ending, repositories, trace))) {
                // Its next try comes first.
                return { type: "retryLater", retryAt: retryAtNow ?? now };
            }
        }
        trace.ending = purpose.type !== "apply";
        // Nothing involving its bases comes before it, so they are read and saved at its place.
        const guard = new ArrivalGuard([...this.kinds.values()], repositories, () => arrival);
        guard.knowFirst(involvement.baseIds, arrival);
        const guarded = guard.guard(repositories);
        const settled = new Map<string, Base>();
        for (const baseId of baseIds) {
            const base = await guarded.bases.findById(baseId);
            if (!base) {
                throw new Error(`the base ${baseId} of arrival ${id} doesn't exist`);
            }
            settled.set(baseId, await settleBase(this.pack, guarded, base, arrival.dueAt));
        }
        const context = { pack: this.pack, arrival, bases: settled, repositories: guarded };
        trace.inKind = kind.kind;
        const changed = await (trace.ending ? kind.end(context) : kind.apply(context));
        trace.inKind = null;
        for (const base of changed) {
            if (!settled.has(base.id)) {
                throw new Error(
                    `arrival ${id} changed the base ${base.id}, which it doesn't involve`
                );
            }
            settled.set(base.id, base);
        }
        // A save takes the rows of its base only, and others that write them don't lock that base:
        // an attacker who recalls its march, or the sender that two hosts share.
        await guarded.bases.lockAttacksOn([...settled.values()], wait);
        await guarded.bases.lockReinforcementsOf([...settled.values()], wait);
        for (const base of settled.values()) {
            await guarded.bases.update(await snapshotReportProfiles(this.pack, guarded, base));
        }
        if (trace.ending) {
            await arrivals.end(arrival, purpose.type === "cancel" ? "cancelled" : "failed", now);
        } else {
            await arrivals.remove(id);
            // A one-off failure in a kind that isn't paused wakes nothing.
            trace.wakes =
                isResting(arrival) ||
                ((arrival.failure?.failures ?? 0) > 0 &&
                    (await this.paused(arrival.kind, now, repositories)));
        }

        // One step into each index, so a base's chain is followed without searching the list.
        const points = arrival.point ? [arrival.point] : [];
        trace.next.push(
            ...(await arrivals.overdueInvolving(
                { baseIds: arrival.baseIds, points },
                endOf(this.clock.now()),
                arrival.baseIds.length + points.length
            ))
        );

        return { type: trace.ending ? "ended" : "applied" };
    }

    /**
     * Whether the arrival is ended safely now, after `ending` decided so: only while that failure
     * is its last one, at most ENDS_WITHIN_MS old, and nothing has paused its kind since (not
     * PAUSE_AT_FAILING arrivals of its kind failing now, itself included, nor a pause that holds).
     * Otherwise it is tried again first, and a pause is noted in `trace`.
     */
    private async mayEnd(
        arrival: ListedArrival,
        ending: Ending,
        { arrivals }: ActionRepositories,
        trace: Trace
    ): Promise<boolean> {
        const { failure } = arrival;
        const now = this.clock.now();
        if (
            !failure ||
            failure.tries !== ending.tries ||
            failure.failedAt.getTime() !== ending.failedAt.getTime() ||
            now.getTime() - failure.failedAt.getTime() > ENDS_WITHIN_MS
        ) {
            return false;
        }

        const failing = await arrivals.countFailing(arrival.kind);
        if (failing >= PAUSE_AT_FAILING) {
            trace.pausedWith = failing;
            return false;
        }
        const pausedUntil = await arrivals.pausedUntil(arrival.kind);
        return !pausedUntil || pausedUntil <= now;
    }

    /** Whether a pause of the kind holds at `now` (see PAUSE_HOLD_MS). Takes no lock. */
    private async paused(
        kind: string,
        now: Date,
        { arrivals }: ActionRepositories
    ): Promise<boolean> {
        const pausedUntil = await arrivals.pausedUntil(kind);
        return pausedUntil !== null && pausedUntil > now;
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

    /**
     * Saves a failure with the arrival, in a transaction of its own, and says when it is tried
     * again: after 1 second, then 2, 4 and so on, at most LONGEST_RETRY_MS.
     *
     * A time limit never counts as a try, nor as a failure of its kind: it is tried again, after as
     * long as it has been failing and at most every LONGEST_RETRY_MS, for as long as it takes,
     * and noted once as stuck after STUCK_AFTER_MS. Its kind is paused while PAUSE_AT_FAILING of
     * its arrivals are failing: the pause holds for PAUSE_HOLD_MS after that, and none of its
     * failures counts as a try meanwhile. An arrival still retries by its own backoff then, by its
     * failures, for its first MAX_TRIES; one that has failed that often, and would be ended if its
     * kind weren't paused, rests: it is tried again after about RESTING_RETRY_MS (see
     * restingRetryMs), unless its kind is woken sooner. After MAX_TRIES counted tries, the failure
     * decides that the arrival is ended, at once (see mayEnd).
     */
    private async failed(
        arrival: ListedArrival,
        error: unknown,
        trace: Trace
    ): Promise<ArrivalFailure> {
        const timedOut = error instanceof ServerBusy;
        const failedAt = this.clock.now();
        const { failure, ending } = trace;
        const seen = { tries: failure?.tries ?? 0, failedAt: failure?.failedAt ?? null };
        // Of its kind, with this one; a time limit isn't.
        const failures = (failure?.failures ?? 0) + (timedOut ? 0 : 1);
        const firstFailedAt = failure?.firstFailedAt ?? failedAt;
        const failingForMs = failedAt.getTime() - firstFailedAt.getTime();
        const lastError = `${ending ? "ending: " : ""}${describe(error)}`;

        return this.unitOfWork.run(async ({ arrivals }) => {
            // The others, and itself once, whoever noted its failures so far.
            const failing = (await arrivals.countFailing(arrival.kind, arrival.id)) + 1;
            if (failing >= PAUSE_AT_FAILING) {
                await arrivals.holdPause(arrival.kind, addMilliseconds(failedAt, PAUSE_HOLD_MS));
            }
            // Locked before the arrival's row: a wake-up of its kind comes before or after this.
            const pausedUntil = await arrivals.lockPause(arrival.kind);
            const paused = pausedUntil !== null && pausedUntil > failedAt;
            if (paused) {
                trace.pausedWith = failing;
            }

            const counted = !timedOut && !paused;
            const tries = seen.tries + (counted ? 1 : 0);
            // While its kind is paused, one that its kind has failed as often as it may rests.
            const resting = paused && !timedOut && !ending && failures >= MAX_TRIES;
            const retryAt = addMilliseconds(
                failedAt,
                resting
                    ? restingRetryMs(arrival.id)
                    : retryDelayMs({ ending, timedOut, counted, tries, failures }, failingForMs)
            );
            const noted = await arrivals.recordFailure(arrival.id, seen, {
                group: failureGroup({
                    timedOut,
                    failures,
                    failingForMs: failure ? failingForMs : null,
                }),
                lastError,
                failedAt,
                retryAt,
                counted,
                timedOut,
            });
            // Not if another server noted a failure meanwhile: that one decides.
            const endsNext = noted && counted && !ending && tries >= MAX_TRIES;
            const stuck =
                noted &&
                timedOut &&
                failingForMs >= STUCK_AFTER_MS &&
                failure !== null &&
                failure.failedAt.getTime() - firstFailedAt.getTime() < STUCK_AFTER_MS;

            return {
                arrival,
                error,
                tries,
                failedAt,
                failingSince: firstFailedAt,
                retryAt,
                ending,
                timedOut,
                counted,
                resting,
                endsNext,
                stuck,
            };
        });
    }

    /**
     * Wakes the kind's resting arrivals, in a unit of work of its own, if they weren't woken in the
     * last WAKE_GAP_MS, and for `pauseEnded` only once its pause ran out (see
     * ArrivalRepository.wake). Notes it in `pass`.
     */
    private async wake(kind: string, why: WakeReason, pass: ArrivalPass): Promise<void> {
        const now = this.clock.now();
        const count = await this.unitOfWork.run(({ arrivals }) =>
            arrivals.wake(kind, now, {
                wokenBefore: addMilliseconds(now, -WAKE_GAP_MS),
                pauseEnded: why === "pauseEnded",
            })
        );
        if (count !== null) {
            pass.woken.push({ kind, count, why });
        }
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

function newTrace(arrival: ListedArrival | null): Trace {
    return {
        next: [],
        failure: arrival?.failure ?? null,
        ending: false,
        pausedWith: null,
        wakes: false,
        inKind: null,
    };
}

/** The queue a failed arrival waits in for its next try: each kind has one for each group. */
function queueOf({ kind, failure }: ListedArrival): string {
    return `${failure?.group} ${kind}`;
}

/** Whether it ran past a time limit when it last failed. */
function isSlow({ failure }: ListedArrival): boolean {
    return failure !== null && failure.group !== "brief" && failure.group !== "often";
}

function notePaused(pass: ArrivalPass, kind: string, failing: number) {
    const known = pass.paused.find((paused) => paused.kind === kind);
    if (known) {
        known.failing = Math.max(known.failing, failing);
    } else {
        pass.paused.push({ kind, failing });
    }
}

/**
 * How long a failure that doesn't rest waits for its next try: a safe ending that failed waits
 * LONGEST_RETRY_MS; a time limit as long as it has been failing; a counted try by the number of
 * counted tries, and a failure while its kind is paused by its failures, as if they counted: 1
 * second, then 2, 4 and so on. Never less than 1 second, nor more than LONGEST_RETRY_MS.
 */
function retryDelayMs(
    {
        ending,
        timedOut,
        counted,
        tries,
        failures,
    }: Pick<ArrivalFailure, "ending" | "timedOut" | "counted" | "tries"> & { failures: number },
    failingForMs: number
): number {
    if (ending) {
        return LONGEST_RETRY_MS;
    }
    const backoffMs = timedOut
        ? failingForMs
        : FIRST_RETRY_MS * 2 ** Math.min((counted ? tries : failures) - 1, MAX_DOUBLINGS);
    return Math.min(Math.max(backoffMs, FIRST_RETRY_MS), LONGEST_RETRY_MS);
}

/**
 * Whether the arrival waits for its next try, or for the worker: a request leaves every failing
 * one to it (see Purpose).
 */
function failingNow(
    arrival: ListedArrival,
    { retriesFailing }: { retriesFailing: boolean },
    now: Date
): boolean {
    return (
        (arrival.retryAt !== null && arrival.retryAt > now) ||
        (!retriesFailing && arrival.failure !== null)
    );
}

/** The later of the two. */
function later(left: Date, right: Date): Date {
    return left >= right ? left : right;
}

/**
 * When a request is told to try again for a failing arrival: whole seconds until its next try, at
 * least 1 and at most MAX_RETRY_AFTER_SECONDS, since it may be applied sooner (its kind woken, a
 * fix, a cancel).
 */
function retryAfter(now: Date, then: Date): number {
    const seconds = Math.ceil((then.getTime() - now.getTime()) / MS_PER_SECOND);
    return Math.min(Math.max(1, seconds), MAX_RETRY_AFTER_SECONDS);
}

/**
 * An error as operators read it: a limit by its reason, an error of the database by its code and
 * reason up to the first colon, without the query or any value it quotes, and anything else by
 * its name and message.
 */
function describe(error: unknown): string {
    if (error instanceof ServerBusy) {
        return `SERVER_BUSY: ${error.reason}`;
    }
    for (let current = error; current instanceof Error; current = current.cause) {
        const code = "code" in current ? current.code : undefined;
        if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
            return `${code}: ${current.message.split(": ")[0]}`;
        }
    }
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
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
