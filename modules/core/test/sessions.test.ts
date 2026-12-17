import { describe, expect, it } from "vitest";

import { capReason, isSessionLive, sessionsPastCap, type Session } from "../src/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const start = new Date("2026-01-01T00:00:00Z");
const daysAfterStart = (days: number) => new Date(start.getTime() + days * DAY_MS);

function session(id: string, createdDay: number, refreshedDay = createdDay): Session {
    return {
        id,
        accountId: "account",
        createdAt: daysAfterStart(createdDay),
        lastRefreshedAt: daysAfterStart(refreshedDay),
        revokedAt: null,
        revokeReason: null,
        deviceLabel: null,
    };
}

describe("isSessionLive", () => {
    it("is live until a refresh token lifetime after its last refresh, not at it", () => {
        const refreshed = session("a", 0, 10);

        expect(isSessionLive(refreshed, new Date(daysAfterStart(70).getTime() - 1), 60)).toBe(true);
        expect(isSessionLive(refreshed, daysAfterStart(70), 60)).toBe(false);
    });

    it("is never live once revoked", () => {
        const revoked = { ...session("a", 0), revokedAt: start, revokeReason: "logout" as const };

        expect(isSessionLive(revoked, start, 60)).toBe(false);
    });
});

describe("sessionsPastCap", () => {
    // Newest first, as the repository lists them.
    const newestFirst = [session("c", 2), session("b", 1), session("a", 0)];
    const limits = { now: daysAfterStart(3), refreshTokenTtlDays: 60 };

    it("with a limit of 1, is every other session", () => {
        expect(sessionsPastCap(newestFirst, { ...limits, maxSessions: 1 })).toEqual(newestFirst);
        expect(capReason(1)).toBe("signed-in-elsewhere");
    });

    it("with a higher limit, is the oldest past it", () => {
        const past = sessionsPastCap(newestFirst, { ...limits, maxSessions: 3 });

        expect(past.map(({ id }) => id)).toEqual(["a"]);
        expect(capReason(3)).toBe("session-cap");
    });

    it("is nothing while there is room", () => {
        expect(sessionsPastCap(newestFirst, { ...limits, maxSessions: 4 })).toEqual([]);
    });

    it("leaves an expired session no place, however new", () => {
        const sessions = [session("new-but-expired", 5), session("old-but-refreshed", 0, 40)];

        const past = sessionsPastCap(sessions, {
            now: daysAfterStart(66),
            refreshTokenTtlDays: 60,
            maxSessions: 3,
        });

        expect(past.map(({ id }) => id)).toEqual(["new-but-expired"]);
    });
});
