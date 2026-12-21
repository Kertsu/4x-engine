import { addressKeyOf, WindowCounter } from "@4x-engine/api";
import { describe, expect, it } from "vitest";

const MINUTE = 60_000;

describe("a window counter", () => {
    it("gives each key its limit per window, and all of it again once the window has ended", () => {
        const counter = new WindowCounter(2, MINUTE);

        expect(counter.take("a", 0)).not.toBeNull();
        expect(counter.take("a", 1000)).not.toBeNull();
        expect(counter.take("a", 2000)).toBeNull();
        expect(counter.take("b", 2000)).not.toBeNull();
        expect(counter.retryAfterSeconds("a", 2000)).toBe(58);
        expect(counter.take("a", MINUTE - 1)).toBeNull();
        expect(counter.retryAfterSeconds("a", MINUTE - 1)).toBe(1);

        expect(counter.take("a", MINUTE)).not.toBeNull();
        expect(counter.take("a", MINUTE)).not.toBeNull();
        expect(counter.take("a", MINUTE)).toBeNull();
    });

    it("rounds the wait up to whole seconds, so that waiting that long is enough", () => {
        const counter = new WindowCounter(1, MINUTE);
        counter.take("a", 0);

        const wait = counter.retryAfterSeconds("a", 1500);

        expect(wait).toBe(59);
        expect(counter.take("a", 1500 + (wait - 1) * 1000)).toBeNull();
        expect(counter.take("a", 1500 + wait * 1000)).not.toBeNull();
    });

    it("takes a place given back again, but only once, and only in the window it was taken in", () => {
        const counter = new WindowCounter(1, MINUTE);
        const place = counter.take("a", 0);
        place?.release();
        place?.release();

        const again = counter.take("a", 10);
        expect(again).not.toBeNull();
        expect(counter.take("a", 20)).toBeNull();

        expect(counter.take("a", MINUTE)).not.toBeNull();
        again?.release();
        expect(counter.take("a", MINUTE + 1)).toBeNull();
    });

    it("starts a new window when the clock has moved back past the start of the last", () => {
        const counter = new WindowCounter(1, MINUTE);
        counter.take("a", MINUTE);

        expect(counter.take("a", 0)).not.toBeNull();
    });

    it("keeps no more keys than its maximum, forgetting ended windows first", () => {
        const counter = new WindowCounter(1, MINUTE, 3);
        counter.take("ended", 0);
        counter.take("a", MINUTE - 2);
        counter.take("b", MINUTE - 1);

        counter.take("c", MINUTE);

        expect(counter.size).toBe(3);
        // a and b still count; the ended one was forgotten.
        expect(counter.take("a", MINUTE)).toBeNull();
        expect(counter.take("b", MINUTE)).toBeNull();
    });

    it("forgets the window that started first when all still run, so a stranger can't fill the memory", () => {
        const counter = new WindowCounter(1, MINUTE, 3);
        for (let index = 0; index < 1000; index += 1) {
            counter.take(`stranger-${index}`, index);
        }

        expect(counter.size).toBe(3);
        // The first were forgotten, so they have their limit again; the last still count.
        expect(counter.take("stranger-0", 1000)).not.toBeNull();
        expect(counter.take("stranger-999", 1000)).toBeNull();
    });
});

describe("the key of an address", () => {
    it.each([
        ["203.0.113.5", "203.0.113.5"],
        ["::ffff:203.0.113.5", "203.0.113.5"],
        ["::ffff:cb00:7105", "203.0.113.5"],
        ["0:0:0:0:0:ffff:203.0.113.5", "203.0.113.5"],
        ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
        ["2001:0db8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
        ["2001:db8::1", "2001:db8:0:0::/64"],
        ["::1", "0:0:0:0::/64"],
        ["fe80::1%eth0", "fe80:0:0:0::/64"],
        ["2001:db8:1:2::1.2.3.4", "2001:db8:1:2::/64"],
        [undefined, "unknown"],
    ])("of %j is %j", (address, key) => {
        expect(addressKeyOf(address)).toBe(key);
    });

    it("tells apart two /64 prefixes that differ only in their last bits", () => {
        expect(addressKeyOf("2001:db8:1:2::1")).not.toBe(addressKeyOf("2001:db8:1:3::1"));
    });
});
