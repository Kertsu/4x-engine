import { MS_PER_SECOND } from "@4x-engine/core";

import { MAX_COUNTED_KEYS } from "./window-counter.js";

/** The most requests per second a budget may allow: times in milliseconds stay exact below it. */
export const MAX_REQUESTS_PER_SECOND = 1000;

/** The largest burst a budget may allow. */
export const MAX_BURST = 1_000_000;

/** What one budget allows each key: a steady rate, and how many requests may come at once. */
export type Budget = {
    /** Requests per second, a whole number from 1 to MAX_REQUESTS_PER_SECOND. */
    perSecond: number;
    /** Requests at once, a whole number from 1 to MAX_BURST. */
    burst: number;
};

/**
 * A token bucket for each key, in memory. A key's bucket holds up to `burst` requests and starts
 * full. Each request takes one, and the bucket fills again by `perSecond` requests a second, one
 * every `1 / perSecond` seconds. So a key may send `burst` requests at once and then `perSecond`
 * a second, and in any `t` seconds at most `burst + perSecond × t`.
 *
 * Kept as the time at which a key's bucket is full again (the generic cell rate algorithm), in
 * units of `1 / (1000 × perSecond)` seconds, so all of it is whole numbers and exact: one request
 * is worth 1000 units, and a millisecond of the clock `perSecond` units.
 *
 * A key whose bucket is full is forgotten, since it is as good as new. It keeps at most `maxKeys`
 * buckets: when all of them are in use, the one used least recently is forgotten, and that key
 * starts again with a full bucket, so a stranger with that many keys loosens the budget, but never
 * fills the memory. A bucket that would be full only later than the clock allows, as when the
 * clock moved back, is full.
 */
export class TokenBuckets {
    /** The time each key's bucket is full again, ordered by its last use. */
    private readonly fullAt = new Map<string, number>();
    private readonly requestUnits = MS_PER_SECOND;

    constructor(
        private readonly budget: Budget,
        private readonly maxKeys: number = MAX_COUNTED_KEYS
    ) {}

    /** Takes a request from `key`'s bucket; false, and nothing taken, when it is empty. */
    take(key: string, now: number): boolean {
        const at = this.unitsOf(now);
        const fullAt = Math.max(this.fullAtOf(key, at), at);
        if (fullAt + this.requestUnits - at > this.capacity) {
            return false;
        }

        this.fullAt.delete(key);
        this.forgetFull(at);
        this.fullAt.set(key, fullAt + this.requestUnits);
        return true;
    }

    /**
     * The whole seconds until `key`'s bucket has a request again, at least 1: once they have
     * passed, a request of that key gets through.
     */
    retryAfterSeconds(key: string, now: number): number {
        const at = this.unitsOf(now);
        const waitUnits = this.fullAtOf(key, at) + this.requestUnits - this.capacity - at;
        const unitsPerSecond = this.budget.perSecond * MS_PER_SECOND;

        return Math.max(1, Math.ceil(waitUnits / unitsPerSecond));
    }

    /** How many keys it keeps now. */
    get size(): number {
        return this.fullAt.size;
    }

    /** What a full bucket holds, in units. */
    private get capacity(): number {
        return this.budget.burst * this.requestUnits;
    }

    private unitsOf(now: number): number {
        return now * this.budget.perSecond;
    }

    /** When `key`'s bucket is full: `at` for one it doesn't keep, or that is full beyond reason. */
    private fullAtOf(key: string, at: number): number {
        const fullAt = this.fullAt.get(key);

        return fullAt === undefined || fullAt > at + this.capacity ? at : fullAt;
    }

    /**
     * Forgets the buckets that are full, from the one used least recently, and while there are
     * `maxKeys`, also those that aren't.
     */
    private forgetFull(at: number) {
        for (const [key, fullAt] of this.fullAt) {
            if (this.fullAt.size < this.maxKeys && fullAt > at) {
                return;
            }
            this.fullAt.delete(key);
        }
    }
}
