import { MS_PER_SECOND } from "@4x-engine/core";

/** How long the first new try waits after one failed, unless configured. */
const DEFAULT_RETRY_MS = MS_PER_SECOND;

/** The longest wait between two tries that fail. */
const MAX_RETRY_MS = 30 * MS_PER_SECOND;

/**
 * The waits between the tries of one read that is made until it works: each twice as long as the
 * one before, up to MAX_RETRY_MS, and shortened by a random part of up to half, so that servers
 * that failed together part.
 */
export class LiveRetry {
    /** Tries that failed since the last that worked. */
    private failures = 0;
    /** Ends the wait before the next try, if one waits. */
    private endWait: (() => void) | null = null;

    constructor(private readonly firstMs = DEFAULT_RETRY_MS) {}

    /** A try worked: the next failure waits as the first one did. */
    worked(): void {
        this.failures = 0;
    }

    /** A try failed: how many milliseconds to wait before the next. */
    failed(): number {
        const longest = Math.min(MAX_RETRY_MS, this.firstMs * 2 ** this.failures);
        this.failures += 1;
        return Math.round(longest / 2 + Math.random() * (longest / 2));
    }

    /** Resolves after `milliseconds`, or at once when `end` is called. */
    wait(milliseconds: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.end(), milliseconds).unref();
            this.endWait = () => {
                clearTimeout(timer);
                this.endWait = null;
                resolve();
            };
        });
    }

    /** Ends the wait, if there is one. */
    end(): void {
        this.endWait?.();
    }
}
