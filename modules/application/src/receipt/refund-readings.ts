import {
    addMilliseconds,
    type ArrivalPending,
    MS_PER_SECOND,
    type Clock,
    type ReceiptProvider,
    type VoidCursor,
} from "@4x-engine/core";

/** Ten minutes: how old an answer may be to count without what the store told since. */
const MAX_ANSWER_AGE_MS = 600 * MS_PER_SECOND;

/** The date of an answer that a wrong clock gave one: so old that it never counts alone. */
export const UNKNOWN_TIME = new Date(0);

type ListVoids = ReceiptProvider["listVoided"];
type Listed = Awaited<ReturnType<ListVoids>>;

/**
 * A refund left for the next pass: an arrival of `baseId` can't be processed now, or this server
 * wasn't the one that left it, and only knows that it was.
 */
export type PendingRefund = {
    isSandbox: boolean;
    baseId: string;
    /** The event windows the receipt scored in: a freeze of them waits for the refund. */
    windowIds: Array<string>;
    error: ArrivalPending;
};

/** What came of one store's answer. */
export type AppliedAnswer = {
    refunded: number;
    pending: Array<PendingRefund>;
    /** False when another answer was used meanwhile, and the rest of this one dropped. */
    isUsed: boolean;
    /** Whether the engine has every refund that was dropped with the rest, whoever applied it. */
    isComplete: boolean;
};

/** Everything a store told up to `through`. */
export type RefundAnswer = {
    /** The saved cursor when the store was asked. The answer counts while it is still there. */
    cursor: VoidCursor | null;
    through: Date;
    /** Null when the store can't be asked. */
    voids: Listed;
    /** Once this server has applied it. */
    applied?: AppliedAnswer;
};

export type RefundOutcome = { answer: RefundAnswer } | { error: unknown };

/** Whether so much may have happened since that the answer doesn't count alone. */
function isOldAnswer({ through }: RefundAnswer, now: Date): boolean {
    return through < addMilliseconds(now, -MAX_ANSWER_AGE_MS);
}

/** Whether nobody has used an answer of the store between the two. */
export function isSameCursor(left: VoidCursor | null, right: VoidCursor | null): boolean {
    return left?.answers === right?.answers && left?.through.getTime() === right?.through.getTime();
}

/**
 * What this server reads from one store. A store that takes longer than a pass waits goes on
 * answering, and its answer is late: see `leave`.
 */
export class RefundReading {
    private question?: Promise<RefundOutcome>;
    private answer?: RefundAnswer;
    private late?: RefundOutcome;
    private turn: Promise<unknown> = Promise.resolve();

    /**
     * The server's clock was wrong: an answer it has, and that of the question in progress, count
     * only together with what the store tells since the saved cursor.
     */
    distrustDates(): void {
        if (this.answer) {
            this.answer.through = UNKNOWN_TIME;
        }
        // Before any pass that waits for it from now on sees it.
        void this.question?.then((outcome) => {
            if ("answer" in outcome) {
                outcome.answer.through = UNKNOWN_TIME;
            }
        });
    }

    /** Whether it has an answer that wasn't used, which may tell of refunds nobody else knows. */
    get hasUnusedAnswer(): boolean {
        return this.answer !== undefined;
    }

    /** The unused answer, if another one was used since the store was asked for it. */
    overtakenBy(cursor: VoidCursor | null): RefundAnswer | undefined {
        return this.answer && !isSameCursor(this.answer.cursor, cursor) ? this.answer : undefined;
    }

    /** Forgets an overtaken answer, once the refunds in it are noted. */
    drop(answer: RefundAnswer): void {
        if (this.answer === answer) {
            this.answer = undefined;
        }
    }

    /**
     * What the store tells since `cursor`, the saved one. Never asks a second question beside one
     * that isn't answered. An answer that no pass has used is taken, once it is old only together
     * with what the store tells since; an overtaken one has to be dropped before. Never rejects.
     */
    read(cursor: VoidCursor | null, now: Date, list: ListVoids): Promise<RefundOutcome> {
        if (this.question) {
            return this.question;
        }
        if (this.answer && !isOldAnswer(this.answer, now)) {
            return Promise.resolve({ answer: this.answer });
        }

        this.question = this.ask(cursor, now, list, this.answer).finally(() => {
            this.question = undefined;
        });
        return this.question;
    }

    /** A pass no longer waits for `question`: what comes of it is late, and taken by takeLate. */
    leave(question: Promise<RefundOutcome>): void {
        void question.then((outcome) => {
            this.late = outcome;
        });
    }

    /** What came of a question that a pass has left, once. */
    takeLate(): RefundOutcome | undefined {
        const outcome = this.late;
        this.late = undefined;

        return outcome;
    }

    /**
     * Applies the answer with `apply` and forgets it. Passes at the same time take turns, and only
     * the first one applies it: the others get what it left for later, and no refund counts twice.
     * Undefined when it is old by its turn, and so doesn't count alone. One that fails to apply is
     * kept.
     */
    applyOnce(
        answer: RefundAnswer,
        clock: Clock,
        apply: () => Promise<AppliedAnswer>
    ): Promise<AppliedAnswer | undefined> {
        const inTurn = this.turn.then(async () => {
            if (answer.applied) {
                return { ...answer.applied, refunded: 0 };
            }
            if (isOldAnswer(answer, clock.now())) {
                return undefined;
            }

            answer.applied = await apply();
            if (this.answer === answer) {
                this.answer = undefined;
            }
            return answer.applied;
        });
        this.turn = inTurn.catch(() => undefined);

        return inTurn;
    }

    /** A question that fails leaves the earlier answer for the next one. */
    private async ask(
        cursor: VoidCursor | null,
        now: Date,
        list: ListVoids,
        earlier?: RefundAnswer
    ): Promise<RefundOutcome> {
        try {
            const isDated = earlier && earlier.through !== UNKNOWN_TIME;
            const voids = await list((isDated ? earlier : cursor)?.through ?? null);
            const answer = { cursor, through: now, voids: withLater(earlier?.voids, voids) };
            this.answer = answer;

            return { answer };
        } catch (error) {
            return { error };
        }
    }
}

/** The readings of a server by store, shared by all that reads refunds on it. */
export class RefundReadings {
    private readonly byStore = new Map<string, RefundReading>();

    of(store: string): RefundReading {
        const reading = this.byStore.get(store) ?? new RefundReading();
        this.byStore.set(store, reading);

        return reading;
    }

    /** See RefundReading.distrustDates, for every store. */
    distrustDates(): void {
        for (const reading of this.byStore.values()) {
            reading.distrustDates();
        }
    }
}

/** Both lists; of a purchase in both, what the later one says. */
function withLater(earlier: Listed | undefined, later: Listed): Listed {
    if (!earlier || !later) {
        return later;
    }

    return [
        ...new Map(
            [...earlier, ...later].map((entry) => [entry.transactionId, entry] as const)
        ).values(),
    ];
}
