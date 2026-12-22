import { expect, it } from "vitest";

import {
    CHAT_PAGE_SIZE,
    chatChannelKey,
    chatPageRange,
    chatText,
    directChannel,
    requirePostInterval,
    type ChatSettings,
} from "../src/index.js";

const code = (expected: string) => expect.objectContaining({ code: expected });
const settings: ChatSettings = { maxLength: 3, postIntervalSeconds: 10, keep: 100 };

it.each([
    ["an empty channel", 0, 100, undefined, { from: 1, to: 0, next: 0 }],
    ["an empty channel, after 0", 0, 100, 0, { from: 1, to: 0, next: 0 }],
    ["the newest page", 120, 100, undefined, { from: 71, to: 120, next: 120 }],
    ["the newest page of a short channel", 10, 100, undefined, { from: 1, to: 10, next: 10 }],
    ["from the oldest kept", 120, 100, 0, { from: 21, to: 70, next: 70 }],
    ["a page in the middle", 120, 100, 50, { from: 51, to: 100, next: 100 }],
    ["the last page", 120, 100, 100, { from: 101, to: 120, next: 120 }],
    ["nothing new", 120, 100, 120, { from: 121, to: 120, next: 120 }],
    ["after the newest", 120, 100, 500, { from: 501, to: 120, next: 120 }],
])("reads %s", (_, lastSeq, keep, after, range) => {
    expect(chatPageRange(lastSeq, keep, after)).toEqual(range);
    const { from, to } = range;
    expect(Math.max(0, to - from + 1)).toBeLessThanOrEqual(CHAT_PAGE_SIZE);
});

it("gives two bases one direct thread, whichever of them asks", () => {
    const [lower, higher] = ["0f000000-0000-4000-8000-000000000000", "a0000000-0000-4000-8000-0"];
    const channel = { kind: "direct", baseIds: [lower, higher] };
    expect(directChannel(lower, higher)).toEqual(channel);
    expect(directChannel(higher, lower)).toEqual(channel);
    expect(chatChannelKey(directChannel(higher, lower))).toBe(`direct:${lower}:${higher}`);
});

it("trims and counts code points", () => {
    expect(chatText(settings, "  a😀b \n")).toBe("a😀b");
    expect(() => chatText(settings, "abcd")).toThrow(code("CHAT_TEXT_TOO_LONG"));
    expect(() => chatText(settings, "😀😀😀😀")).toThrow(code("CHAT_TEXT_TOO_LONG"));
});

it.each([
    "",
    " \t\n",
    "\u00a0\u3000",
    "\u200b\u200c\u200d",
    "\u3164\u115f",
    "\ufeff\u2060\u00ad",
    "\u0001",
])("refuses %j as blank", (text) => {
    expect(() => chatText(settings, text)).toThrow(code("INVALID_CHAT_TEXT"));
});

it.each(["a\0", "\0", "\ud800", "a\udfff", "\udc00\ud800"])(
    "refuses %j, which can't be stored",
    (text) => {
        expect(() => chatText(settings, text)).toThrow(code("INVALID_CHAT_TEXT"));
    }
);

it("waits the interval from the last post, and not at all without one", () => {
    const last = new Date("2026-01-01T00:00:00Z");
    expect(() => requirePostInterval(settings, last, new Date("2026-01-01T00:00:09Z"))).toThrow(
        expect.objectContaining({
            code: "CHAT_RATE_LIMITED",
            message: "until 2026-01-01T00:00:10.000Z",
        })
    );
    requirePostInterval(settings, last, new Date("2026-01-01T00:00:10Z"));
    requirePostInterval(settings, null, last);
    requirePostInterval({ ...settings, postIntervalSeconds: 0 }, last, new Date(0));
});

it("holds a base back only within the interval of a last post timed ahead", () => {
    const ahead = new Date("2026-01-01T00:00:05Z");
    expect(() => requirePostInterval(settings, ahead, new Date("2026-01-01T00:00:00Z"))).toThrow(
        expect.objectContaining({ message: "until 2026-01-01T00:00:15.000Z" })
    );
    // A day ahead: free now, and held back on both sides of that time once it comes.
    const tomorrow = new Date("2026-01-02T00:00:00Z");
    requirePostInterval(settings, tomorrow, ahead);
    requirePostInterval(settings, tomorrow, new Date("2026-01-01T23:59:50Z"));
    for (const held of ["2026-01-01T23:59:51Z", "2026-01-02T00:00:09Z"]) {
        expect(() => requirePostInterval(settings, tomorrow, new Date(held))).toThrow(
            code("CHAT_RATE_LIMITED")
        );
    }
    requirePostInterval(settings, tomorrow, new Date("2026-01-02T00:00:10Z"));
});
