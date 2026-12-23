/**
 * The reads of the live alliance feed on one server, one after the other, so that together they
 * wait for at most one connection, however many alliances and bases need one at once.
 */
export class LiveReadQueue {
    private last: Promise<unknown> = Promise.resolve();
    private stopped = false;

    /**
     * Runs `read` once the reads queued before it have ended, failed or not. Throws once the queue
     * has stopped.
     */
    run<T>(read: () => Promise<T>): Promise<T> {
        const next = this.last.then(() => {
            if (this.stopped) {
                throw new Error("the live reads have stopped");
            }
            return read();
        });
        this.last = next.catch(() => undefined);
        return next;
    }

    /** Starts no more reads, those that wait included, and resolves once the one in progress ended. */
    async stop(): Promise<void> {
        this.stopped = true;
        await this.last;
    }
}
