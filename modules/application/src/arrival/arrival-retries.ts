import { type Clock, type ListedArrival } from "@4x-engine/core";

/**
 * How many tries of arrivals that failed before a pass makes at most between two searches for
 * those that never failed, and after how long it starts no further one: an arrival that never
 * failed waits for at most one such slice, about 250 ms, or one try that runs long. It is also how
 * far ahead the time of tries that fail again is saved up (see RetryCredit), and how long a queue's
 * turn goes on while its tries are applied (see RetryLine.note).
 */
export const RETRY_SLICE_TRIES = 20;
export const RETRY_SLICE_MS = 250;

/**
 * How long tries that fail again may take on one credit, against the time that passes otherwise: a
 * third, so a quarter of a server's time; in tries, a slice is a third of a batch of those that
 * never failed while they keep coming (and at least one).
 */
export const RETRY_SHARE = 1 / 3;

/**
 * Of how many tries of one that is set aside one waits in full for its locks: brief waits alone
 * could miss, again and again, the moments when locks that are taken over and over are free.
 */
const FULL_WAIT_EVERY = 10;

/**
 * How long, in milliseconds, tries on this server of arrivals that failed before may still fail:
 * it grows by a third of the time that passes otherwise (RETRY_SHARE), up to RETRY_SLICE_MS, and
 * each such try that fails again spends what it took. Nothing else spends it: not the first try of
 * an arrival, nor one that is applied, busy, held back or gone.
 *
 * Such a try starts only while there is some left, so it is never further below 0 than one try
 * took (and its safe ending, if that fails too), which the time limits of a transaction bound:
 * three times as long pays it back. Only those set aside at their turn (see RetryLine.aside) may
 * add a try each.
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
 * Whose turn it is among the arrivals that failed before or were set aside, on this server: the
 * line their queues (see queueOf) stand in, and what their tries that fail again may still spend.
 */
export class RetryLine {
    /** What tries that fail again may still spend on this server, by creditOf. */
    private readonly credits = new Map<string, RetryCredit>();
    /**
     * The queues with one to try, first to last, and how long the turn of each has taken so far
     * (see next).
     */
    private readonly line = new Map<string, number>();
    /** Whether the last try was of one that ran past a time limit (see next). */
    private lastTryWasSlow = false;
    /**
     * Those whose last try found their locks taken, or ended its pass (its connection was lost),
     * whether they ever failed or not, first to last. They are out of the searches, so that none
     * holds up the others again, and wait in one queue of their own, each once a pass at most. It
     * needs no credit: each had its turn, and noted no failure at it. It grows by one for each half
     * second waited, or for a pass, so it stays short.
     *
     * `turn` counts the tries of each towards the next that waits in full (see waitsBriefly).
     */
    private readonly aside = new Map<string, { arrival: ListedArrival; turn: number }>();

    constructor(private readonly clock: Clock) {}

    /** The ids of those set aside, which a search leaves out. */
    asideIds(): Iterable<string> {
        return this.aside.keys();
    }

    isAside(id: string): boolean {
        return this.aside.has(id);
    }

    /**
     * Whether its next try waits only briefly for its locks: when it is set aside, but for every
     * tenth of those tries (FULL_WAIT_EVERY).
     */
    waitsBriefly(id: string): boolean {
        const turn = this.aside.get(id)?.turn;
        return turn !== undefined && turn % FULL_WAIT_EVERY !== FULL_WAIT_EVERY - 1;
    }

    /**
     * The queues of `due`, which failed and are due for their next try, and of those set aside, but
     * for `skipIds`. The queues, and those that their kind failed in each, start anywhere among
     * them, so that servers that search at the same time don't go along the same ones side by side,
     * and one that starts anew again and again doesn't begin with the same queues each time.
     */
    queuesOf(
        due: ReadonlyArray<ListedArrival>,
        skipIds: ReadonlySet<string>
    ): Map<string, Array<ListedArrival>> {
        const queues = new Map<string, Array<ListedArrival>>();
        for (const arrival of due) {
            const queue = queueOf(arrival);
            queues.set(queue, [...(queues.get(queue) ?? []), arrival]);
        }
        for (const [queue, waiting] of queues) {
            if (!isSlow(waiting[0])) {
                queues.set(queue, fromAnywhere(waiting));
            }
        }
        queues.set(
            ASIDE,
            [...this.aside.values()]
                .map(({ arrival }) => arrival)
                .filter(({ id }) => !skipIds.has(id))
        );
        return new Map(fromAnywhere([...queues]));
    }

    /**
     * Takes the next one to try out of `queues`: of the first queue in line whose credit isn't
     * spent. A queue joins the line at its end when it has one to try, leaves it when it has none,
     * and keeps its place in between, also while its credit is spent, until its turn is over (see
     * note). So of the queues that share a credit, none has two turns while another waits for one.
     *
     * After a try of one that ran past a time limit, which may take that long again, it is the
     * turn of the first queue of those that didn't, if any.
     */
    next(queues: ReadonlyMap<string, Array<ListedArrival>>): ListedArrival | null {
        const now = this.clock.now();
        for (const queue of this.line.keys()) {
            if (!queues.get(queue)?.length) {
                this.line.delete(queue);
            }
        }
        for (const [queue, { length }] of queues) {
            if (length > 0) {
                this.line.set(queue, this.line.get(queue) ?? 0);
            }
        }

        const ready = [...this.line.keys()]
            .map((queue) => queues.get(queue)!)
            .filter(([first]) => this.isAside(first.id) || this.creditOf(first).left(now) > 0);
        const next =
            (this.lastTryWasSlow ? ready.find(([first]) => !isSlow(first)) : undefined) ?? ready[0];
        if (!next) {
            return null;
        }

        this.lastTryWasSlow = isSlow(next[0]);
        return next.shift()!;
    }

    /**
     * Notes how a try went, of any arrival: one that is `setAside` goes behind those that are
     * already. If one that had failed before fails again, it spends its credit. The turn of the
     * queue it was taken from is over, and that goes to the end of the line, unless the try was
     * applied and the turn has taken less than RETRY_SLICE_MS: so those that work don't wait for a
     * turn each.
     */
    note(
        arrival: ListedArrival,
        tookMs: number,
        { applied, failed, setAside }: { applied: boolean; failed: boolean; setAside: boolean }
    ): void {
        if (arrival.failure && failed) {
            this.creditOf(arrival).spend(tookMs, this.clock.now());
        }

        const turnBefore = this.aside.get(arrival.id)?.turn;
        const wasAside = this.aside.delete(arrival.id);
        if (arrival.failure || wasAside) {
            const queue = wasAside ? ASIDE : queueOf(arrival);
            const turnMs = (this.line.get(queue) ?? 0) + tookMs;
            const goesOn = applied && turnMs < RETRY_SLICE_MS;
            if (!goesOn) {
                this.line.delete(queue);
            }
            this.line.set(queue, goesOn ? turnMs : 0);
        }
        if (setAside) {
            // Those set aside one after the other begin at different turns, so that their full waits
            // don't all come in one pass.
            const turn = turnBefore === undefined ? this.aside.size : turnBefore + 1;
            this.aside.set(arrival.id, { arrival, turn });
        }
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
        const credit = this.credits.get(key) ?? new RetryCredit();
        this.credits.set(key, credit);
        return credit;
    }
}

/** The queue of those set aside, of every kind. */
const ASIDE = "aside";

/** The queue a failed arrival waits in for its next try: each kind has one for each group. */
function queueOf({ kind, failure }: ListedArrival): string {
    return `${failure?.group} ${kind}`;
}

/** Whether it ran past a time limit when it last failed. */
function isSlow({ failure }: ListedArrival): boolean {
    return failure !== null && failure.group !== "brief" && failure.group !== "often";
}

/** The same in a circle, from a random one on. */
function fromAnywhere<T>(items: ReadonlyArray<T>): Array<T> {
    const from = Math.floor(Math.random() * items.length);
    return [...items.slice(from), ...items.slice(0, from)];
}
