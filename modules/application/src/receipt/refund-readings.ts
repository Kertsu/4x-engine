import {
    addMilliseconds,
    MS_PER_SECOND,
    type ReceiptProvider,
    type VoidCursor,
} from "@4x-engine/core";

/** Ten minutes: how old an answer may be to count without what the store told since. */
const MAX_ANSWER_AGE_MS = 600 * MS_PER_SECOND;

type ListVoids = ReceiptProvider["listVoided"];
type Listed = Awaited<ReturnType<ListVoids>>;

/** Everything a store told up to `through`. */
export type RefundAnswer = {
    /** The saved cursor when the store was asked. The answer counts while it is still there. */
    cursor: VoidCursor | null;
    through: Date;
    /** Null when the store can't be asked. */
    voids: Listed;
};

export type RefundOutcome = { answer: RefundAnswer } | { error: unknown };

/** Whether so much may have happened since that the answer doesn't count alone. */
export function isOldAnswer({ through }: Pick<RefundAnswer, "through">, now: Date): boolean {
    return through < addMilliseconds(now, -MAX_ANSWER_AGE_MS);
}

/** Whether nobody has used an answer of the store between the two. */
export function isSameCursor(left: VoidCursor | null, right: VoidCursor | null): boolean {
    return left?.answers === right?.answers && left?.through.getTime() === right?.through.getTime();
}

/**
 * What this server reads from one store. A store that takes longer than a pass waits goes on
 * answering, and a later pass uses the answer, so a long history gets read however long it takes.
 */
export class RefundReading {
    private question?: Promise<RefundOutcome>;
    private answer?: RefundAnswer;

    /**
     * What the store tells since `cursor`, the saved one. Never asks a second question beside one
     * that isn't answered. An answer that no pass has used is taken if it belongs to this cursor;
     * once it is old, only together with what the store tells since. Never rejects.
     */
    read(cursor: VoidCursor | null, now: Date, list: ListVoids): Promise<RefundOutcome> {
        if (this.question) {
            return this.question;
        }
        if (this.answer && !isSameCursor(this.answer.cursor, cursor)) {
            this.answer = undefined;
        }
        if (this.answer && !isOldAnswer(this.answer, now)) {
            return Promise.resolve({ answer: this.answer });
        }

        this.question = this.ask(cursor, now, list, this.answer).finally(() => {
            this.question = undefined;
        });
        return this.question;
    }

    /** Forgets an answer that was used, or that another pass made out of date. */
    drop(answer: RefundAnswer): void {
        if (this.answer === answer) {
            this.answer = undefined;
        }
    }

    /** A question that fails leaves the earlier answer for the next one. */
    private async ask(
        cursor: VoidCursor | null,
        now: Date,
        list: ListVoids,
        earlier?: RefundAnswer
    ): Promise<RefundOutcome> {
        try {
            const voids = await list((earlier ?? cursor)?.through ?? null);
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
