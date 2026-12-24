/** Lets at most `free` requests run at once. The others wait their turn, first come first served. */
export class RequestSlots {
    private readonly waiting = new Set<() => void>();

    constructor(private free: number) {}

    /**
     * Runs `request` once a slot is free. Rejects with the reason of `signal`, and never starts it,
     * when that is aborted first.
     */
    async run<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
        await this.take(signal);
        try {
            return await request();
        } finally {
            this.release();
        }
    }

    private async take(signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        if (this.free > 0) {
            this.free -= 1;
            return;
        }

        await new Promise<void>((resolve, reject) => {
            const start = () => {
                signal.removeEventListener("abort", giveUp);
                resolve();
            };
            const giveUp = () => {
                this.waiting.delete(start);
                reject(signal.reason);
            };
            this.waiting.add(start);
            signal.addEventListener("abort", giveUp, { once: true });
        });
    }

    /** Hands the slot to the one that waits longest, if any. */
    private release(): void {
        const [next] = this.waiting;
        if (next) {
            this.waiting.delete(next);
            next();
        } else {
            this.free += 1;
        }
    }
}
