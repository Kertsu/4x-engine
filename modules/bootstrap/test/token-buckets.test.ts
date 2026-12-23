import { TokenBuckets } from "@4x-engine/api";
import { describe, expect, it } from "vitest";

/** How many of `count` requests at `now` get through. */
function takeMany(buckets: TokenBuckets, key: string, now: number, count: number): number {
    return Array.from({ length: count }, () => buckets.take(key, now)).filter(Boolean).length;
}

describe("token buckets", () => {
    it("let a key send its burst at once, then one request every 1 / perSecond seconds", () => {
        const buckets = new TokenBuckets({ perSecond: 10, burst: 20 });

        expect(takeMany(buckets, "a", 0, 25)).toBe(20);
        expect(buckets.take("a", 99)).toBe(false);
        expect(buckets.take("a", 100)).toBe(true);
        expect(buckets.take("a", 100)).toBe(false);
        expect(takeMany(buckets, "a", 1100, 20)).toBe(10);
        expect(takeMany(buckets, "b", 1100, 25)).toBe(20);
    });

    it("fill up to their burst and no further, however long a key waits", () => {
        const buckets = new TokenBuckets({ perSecond: 2, burst: 3 });
        takeMany(buckets, "a", 0, 3);

        expect(takeMany(buckets, "a", 3_600_000, 10)).toBe(3);
    });

    it("hold at most burst + perSecond × t requests in any t seconds", () => {
        const buckets = new TokenBuckets({ perSecond: 3, burst: 5 });
        let taken = 0;
        for (let now = 0; now <= 10_000; now += 5) {
            taken += takeMany(buckets, "a", now, 2);
        }

        expect(taken).toBe(5 + 30);
    });

    it("say in whole seconds, rounded up, when a request gets through again", () => {
        const buckets = new TokenBuckets({ perSecond: 1, burst: 2 });
        takeMany(buckets, "a", 0, 2);

        expect(buckets.retryAfterSeconds("a", 0)).toBe(1);
        expect(buckets.retryAfterSeconds("a", 999)).toBe(1);
        expect(buckets.take("a", 999)).toBe(false);
        expect(buckets.take("a", 1000)).toBe(true);
        expect(buckets.retryAfterSeconds("unknown", 0)).toBe(1);

        const slow = new TokenBuckets({ perSecond: 1, burst: 1 });
        slow.take("a", 0);
        slow.take("a", 1000);
        slow.take("a", 2000);
        expect(slow.retryAfterSeconds("a", 2500)).toBe(1);
        expect(slow.take("a", 2999)).toBe(false);
        expect(slow.retryAfterSeconds("a", 2999)).toBe(1);
        expect(slow.take("a", 3000)).toBe(true);
        expect(slow.retryAfterSeconds("a", 3000)).toBe(1);
    });

    it("count exactly at rates that don't divide a second", () => {
        const buckets = new TokenBuckets({ perSecond: 3, burst: 1 });
        const times = [0, 333, 334, 667, 668, 1001, 1002];

        expect(times.map((now) => buckets.take("a", now))).toEqual([
            true,
            false,
            true,
            false,
            true,
            false,
            true,
        ]);
    });

    it("forget a key whose bucket is full again, and keep at most maxKeys", () => {
        const buckets = new TokenBuckets({ perSecond: 1, burst: 1 }, 3);
        for (const key of ["a", "b", "c"]) {
            buckets.take(key, 0);
        }
        expect(buckets.size).toBe(3);

        buckets.take("d", 500);
        expect(buckets.size).toBe(3);
        expect(buckets.take("a", 500)).toBe(true);

        buckets.take("e", 5000);
        expect(buckets.size).toBe(1);
    });

    it("treat a bucket as full when the clock moved back", () => {
        const buckets = new TokenBuckets({ perSecond: 1, burst: 2 });
        takeMany(buckets, "a", 3_600_000, 2);

        expect(takeMany(buckets, "a", 0, 3)).toBe(2);
    });
});
