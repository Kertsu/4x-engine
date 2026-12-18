import { DEFAULT_DATABASE_LIMITS } from "@4x-engine/persistence";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
    appConfigFromEnvironment,
    portFromEnvironment,
    shutdownTimeoutFromEnvironment,
} from "../src/config/environment.js";

beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgres://unused");
    vi.stubEnv("CONTENT_PACK", "unused");
});

afterEach(() => vi.unstubAllEnvs());

it("uses the defaults for what is unset or empty", () => {
    vi.stubEnv("DATABASE_LOCK_TIMEOUT_SECONDS", "");

    expect(appConfigFromEnvironment()).toMatchObject({
        databasePoolSize: undefined,
        databaseLimits: DEFAULT_DATABASE_LIMITS,
        pruneIntervalMs: undefined,
        pruneMarginMs: undefined,
        eventHistoryMs: undefined,
        authSecret: "dev-secret",
        accessTokenTtlSeconds: undefined,
        refreshTokenTtlDays: undefined,
        maxSessionsPerAccount: undefined,
        eventFreezePollMs: 5000,
        live: { connectionsPerSession: undefined },
    });
    expect(portFromEnvironment()).toBe(3000);
    expect(shutdownTimeoutFromEnvironment()).toBe(20_000);
});

it("reads each limit in seconds", () => {
    vi.stubEnv("DATABASE_POOL_SIZE", "20");
    vi.stubEnv("DATABASE_CONNECTION_TIMEOUT_SECONDS", "1");
    vi.stubEnv("DATABASE_QUERY_TIMEOUT_SECONDS", "2");
    vi.stubEnv("DATABASE_LOCK_TIMEOUT_SECONDS", "0.5");
    vi.stubEnv("DATABASE_TRANSACTION_TIMEOUT_SECONDS", "4");
    vi.stubEnv("DATABASE_LONG_TRANSACTION_TIMEOUT_SECONDS", "5");
    vi.stubEnv("DATABASE_IDLE_TRANSACTION_TIMEOUT_SECONDS", "6");
    vi.stubEnv("PRUNE_INTERVAL_MINUTES", "7");
    vi.stubEnv("PRUNE_MARGIN_HOURS", "0");
    vi.stubEnv("EVENT_HISTORY_DAYS", "1.5");
    vi.stubEnv("ACCESS_TOKEN_TTL_SECONDS", "60");
    vi.stubEnv("REFRESH_TOKEN_TTL_DAYS", "30");
    vi.stubEnv("MAX_SESSIONS_PER_ACCOUNT", "3");
    vi.stubEnv("EVENT_FREEZE_POLL_SECONDS", "0.5");

    expect(appConfigFromEnvironment()).toMatchObject({
        databasePoolSize: 20,
        databaseLimits: {
            connectionMs: 1000,
            queryMs: 2000,
            lockMs: 500,
            transactionMs: 4000,
            longTransactionMs: 5000,
            idleTransactionMs: 6000,
        },
        pruneIntervalMs: 420_000,
        pruneMarginMs: 0,
        eventHistoryMs: 129_600_000,
        accessTokenTtlSeconds: 60,
        refreshTokenTtlDays: 30,
        maxSessionsPerAccount: 3,
        eventFreezePollMs: 500,
    });
});

it("turns the event freeze loop off with EVENT_FREEZE_POLL_SECONDS=0", () => {
    vi.stubEnv("EVENT_FREEZE_POLL_SECONDS", "0");

    expect(appConfigFromEnvironment().eventFreezePollMs).toBeUndefined();
});

it.each([
    ["DATABASE_POOL_SIZE", "ten"],
    ["DATABASE_POOL_SIZE", "1"],
    ["DATABASE_POOL_SIZE", "2.5"],
    ["DATABASE_QUERY_TIMEOUT_SECONDS", "abc"],
    ["DATABASE_QUERY_TIMEOUT_SECONDS", "10s"],
    ["DATABASE_QUERY_TIMEOUT_SECONDS", " "],
    // Postgres reads 0 as "no limit", also when it only rounds to it.
    ["DATABASE_LOCK_TIMEOUT_SECONDS", "0"],
    ["DATABASE_LOCK_TIMEOUT_SECONDS", "0.0001"],
    ["DATABASE_TRANSACTION_TIMEOUT_SECONDS", "-1"],
    ["DATABASE_TRANSACTION_TIMEOUT_SECONDS", "Infinity"],
    // Past what a timer can hold, Node would prune every millisecond.
    ["PRUNE_INTERVAL_MINUTES", "40000"],
    ["PRUNE_MARGIN_HOURS", "a day"],
    // No history at all would close a leaderboard the moment it can be final.
    ["EVENT_HISTORY_DAYS", "0"],
    ["EVENT_HISTORY_DAYS", "40000"],
    ["EVENT_HISTORY_DAYS", "a month"],
    // A token that never works, or one that works for days after it was taken.
    ["ACCESS_TOKEN_TTL_SECONDS", "0"],
    ["ACCESS_TOKEN_TTL_SECONDS", "90.5"],
    ["ACCESS_TOKEN_TTL_SECONDS", "86401"],
    ["ACCESS_TOKEN_TTL_SECONDS", "15m"],
    ["REFRESH_TOKEN_TTL_DAYS", "0"],
    ["REFRESH_TOKEN_TTL_DAYS", "1.5"],
    ["REFRESH_TOKEN_TTL_DAYS", "3651"],
    ["REFRESH_TOKEN_TTL_DAYS", "60d"],
    // An account without a session can't sign in at all.
    ["MAX_SESSIONS_PER_ACCOUNT", "0"],
    ["MAX_SESSIONS_PER_ACCOUNT", "1.5"],
    ["MAX_SESSIONS_PER_ACCOUNT", "101"],
    ["MAX_SESSIONS_PER_ACCOUNT", "one"],
    ["EVENT_FREEZE_POLL_SECONDS", "-1"],
    ["EVENT_FREEZE_POLL_SECONDS", "often"],
])("refuses %s=%s by name", (name, value) => {
    vi.stubEnv(name, value);

    expect(() => appConfigFromEnvironment()).toThrow(new RegExp(`^${name} must be .*"${value}"$`));
});

it("refuses a port that isn't one", () => {
    vi.stubEnv("PORT", "70000");

    expect(() => portFromEnvironment()).toThrow(
        'PORT must be a whole number, from 0 to 65535; got "70000"'
    );
});

it("refuses a shutdown without a time limit", () => {
    vi.stubEnv("SHUTDOWN_TIMEOUT_SECONDS", "0");

    expect(() => shutdownTimeoutFromEnvironment()).toThrow(/^SHUTDOWN_TIMEOUT_SECONDS must be/);
});

it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["true", true],
])("reads PACK_ALLOW_DOWNGRADE=%s", (value, allowPackDowngrade) => {
    vi.stubEnv("PACK_ALLOW_DOWNGRADE", value);

    expect(appConfigFromEnvironment()).toMatchObject({ allowPackDowngrade });
});

it.each(["1", "yes", "TRUE"])("refuses PACK_ALLOW_DOWNGRADE=%s by name", (value) => {
    vi.stubEnv("PACK_ALLOW_DOWNGRADE", value);

    expect(() => appConfigFromEnvironment()).toThrow(
        `PACK_ALLOW_DOWNGRADE must be "true" or "false"; got "${value}"`
    );
});

it("refuses a pack downgrade in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PACK_ALLOW_DOWNGRADE", "false");
    expect(appConfigFromEnvironment()).toMatchObject({ allowPackDowngrade: false });

    vi.stubEnv("PACK_ALLOW_DOWNGRADE", "true");
    expect(() => appConfigFromEnvironment()).toThrow(
        'PACK_ALLOW_DOWNGRADE must not be "true" with NODE_ENV=production'
    );
});

it("writes every analytics kind unless told otherwise", () => {
    expect(appConfigFromEnvironment().analytics).toEqual({ enabled: true, disabledKinds: [] });
});

it("reads the analytics switch and the kinds it leaves out, without spaces or empty entries", () => {
    vi.stubEnv("ANALYTICS_ENABLED", "false");
    vi.stubEnv("ANALYTICS_DISABLED_KINDS", " building.upgraded,, unit.trained ,");

    expect(appConfigFromEnvironment().analytics).toEqual({
        enabled: false,
        disabledKinds: ["building.upgraded", "unit.trained"],
    });
});

it.each(["1", "no", "TRUE"])("refuses ANALYTICS_ENABLED=%s by name", (value) => {
    vi.stubEnv("ANALYTICS_ENABLED", value);

    expect(() => appConfigFromEnvironment()).toThrow(`ANALYTICS_ENABLED must be "true" or "false"`);
});

it("turns live updates off with LIVE_ENABLED=false, and reads their limit", () => {
    vi.stubEnv("LIVE_CONNECTIONS_PER_SESSION", "3");
    expect(appConfigFromEnvironment().live).toEqual({ connectionsPerSession: 3 });

    vi.stubEnv("LIVE_ENABLED", "false");
    expect(appConfigFromEnvironment().live).toBeUndefined();

    vi.stubEnv("LIVE_ENABLED", "no");
    expect(() => appConfigFromEnvironment()).toThrow('LIVE_ENABLED must be "true" or "false"');
    vi.stubEnv("LIVE_ENABLED", "");
    for (const wrong of ["0", "101", "1.5"]) {
        vi.stubEnv("LIVE_CONNECTIONS_PER_SESSION", wrong);
        expect(() => appConfigFromEnvironment()).toThrow(
            "LIVE_CONNECTIONS_PER_SESSION must be a whole number of connections, from 1 to 100"
        );
    }
});
