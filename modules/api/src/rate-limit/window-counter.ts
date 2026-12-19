import { MS_PER_SECOND } from "@4x-engine/core";

/**
 * The most keys a counter keeps, such as addresses. About 200 bytes each, so 10 MB at most
 * however many addresses a stranger sends from.
 */
export const MAX_COUNTED_KEYS = 50_000;

/** A place taken from a counter. */
export type CountedPlace = {
    /** Gives the place back to its window, if that window still runs. Twice does nothing. */
    release(): void;
};

type Window = { startedAt: number; used: number };

/**
 * Counts what each key uses of a limit in fixed windows, in memory. A key's window starts with
 * the first place it takes, and when it has ended the key has the whole limit again. So a key
 * gets at most `limit` places per window, and up to twice that across the end of one window and
 * the start of the next.
 *
 * It keeps at most `maxKeys` windows. A key whose window has ended is forgotten as soon as
 * another key starts a window. When all of them still run, the one that started first is
 * forgotten, so that key starts again with the whole limit: a stranger with more addresses than
 * that gives those keys more room, but never fills the memory.
 *
 * Times are milliseconds from the caller's clock. A window that starts after `now`, as when the
 * clock moved back, has ended.
 */
export class WindowCounter {
    private readonly windows = new Map<string, Window>();

    constructor(
        private readonly limit: number,
        private readonly windowMs: number,
        private readonly maxKeys: number = MAX_COUNTED_KEYS
    ) {}

    /** Takes a place for `key`, or returns null when its window has none left. */
    take(key: string, now: number): CountedPlace | null {
        const window = this.windowOf(key, now);
        if (window.used >= this.limit) {
            return null;
        }

        window.used += 1;
        let released = false;
        return {
            release: () => {
                if (!released) {
                    released = true;
                    window.used -= 1;
                }
            },
        };
    }

    /**
     * The whole seconds until `key`'s window ends, at least 1: once they have passed, the key has
     * its whole limit again.
     */
    retryAfterSeconds(key: string, now: number): number {
        const window = this.windows.get(key);
        const endsAt = window ? window.startedAt + this.windowMs : now;

        return Math.max(1, Math.ceil((endsAt - now) / MS_PER_SECOND));
    }

    /** How many keys it keeps now. */
    get size(): number {
        return this.windows.size;
    }

    private windowOf(key: string, now: number): Window {
        const current = this.windows.get(key);
        if (current && this.runs(current, now)) {
            return current;
        }

        this.windows.delete(key);
        this.forgetEnded(now);
        const window = { startedAt: now, used: 0 };
        this.windows.set(key, window);
        return window;
    }

    /**
     * Forgets the windows that have ended, from the one that started first, and while there are
     * `maxKeys`, also those that still run. A window keeps its place in the map from its start, so
     * the first ones started first.
     */
    private forgetEnded(now: number) {
        for (const [key, window] of this.windows) {
            if (this.windows.size < this.maxKeys && this.runs(window, now)) {
                return;
            }
            this.windows.delete(key);
        }
    }

    private runs(window: Window, now: number): boolean {
        return window.startedAt <= now && now < window.startedAt + this.windowMs;
    }
}
