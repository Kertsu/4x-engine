import { MAX_CLOCK_DIFFERENCE_MS } from "@4x-engine/core";
import { DEFAULT_DATABASE_LIMITS } from "@4x-engine/persistence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    appConfigFromEnvironment,
    portFromEnvironment,
    shutdownTimeoutFromEnvironment,
} from "../src/config/environment.js";

/** Long enough for a server without DEV_AUTH. */
const SECRET = "s".repeat(32);

beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgres://unused");
    vi.stubEnv("CONTENT_PACK", "unused");
    vi.stubEnv("AUTH_SECRET", SECRET);
    vi.stubEnv("DEV_AUTH", undefined);
    vi.stubEnv("IDENTITY_FAKE", undefined);
    vi.stubEnv("GOOGLE_CLIENT_IDS", undefined);
    vi.stubEnv("APPLE_CLIENT_IDS", undefined);
    vi.stubEnv("RECEIPTS_FAKE", undefined);
    vi.stubEnv("APP_STORE_BUNDLE_ID", undefined);
    vi.stubEnv("APPLE_SANDBOX", undefined);
    vi.stubEnv("APP_STORE_ISSUER_ID", undefined);
    vi.stubEnv("APP_STORE_KEY_ID", undefined);
    vi.stubEnv("APP_STORE_PRIVATE_KEY", undefined);
    vi.stubEnv("FCM_SERVICE_ACCOUNT_KEY", undefined);
    vi.stubEnv("FCM_PROJECT_ID", undefined);
    vi.stubEnv("NODE_ENV", undefined);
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
        devAuth: false,
        authSecret: SECRET,
        accessTokenTtlSeconds: undefined,
        refreshTokenTtlDays: undefined,
        maxSessionsPerAccount: undefined,
        eventFreezePollMs: 5000,
        arrivalsPollMs: 1000,
        live: { connectionsPerSession: undefined },
        packActiveCheckMs: 5000,
        maxClockDifferenceMs: 2500,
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
    vi.stubEnv("ACCOUNT_DELETION_GRACE_DAYS", "30");
    vi.stubEnv("EVENT_FREEZE_POLL_SECONDS", "0.5");
    vi.stubEnv("ARRIVALS_POLL_SECONDS", "0.25");
    vi.stubEnv("PACK_ACTIVE_CHECK_SECONDS", "2.5");
    vi.stubEnv("NOTIFICATIONS_POLL_SECONDS", "0.25");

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
        accountDeletionGraceDays: 30,
        eventFreezePollMs: 500,
        arrivalsPollMs: 250,
        notificationPollMs: 250,
        packActiveCheckMs: 2500,
    });
});

it("takes ACCOUNT_DELETION_GRACE_DAYS=0 for no wait, and leaves it unset by default", () => {
    expect(appConfigFromEnvironment().accountDeletionGraceDays).toBeUndefined();
    vi.stubEnv("ACCOUNT_DELETION_GRACE_DAYS", "0");

    expect(appConfigFromEnvironment().accountDeletionGraceDays).toBe(0);
});

it("looks for pushes to send every 2 seconds unless NOTIFICATIONS_POLL_SECONDS says, 0 never", () => {
    expect(appConfigFromEnvironment().notificationPollMs).toBe(2000);
    vi.stubEnv("NOTIFICATIONS_POLL_SECONDS", "0.25");
    expect(appConfigFromEnvironment().notificationPollMs).toBe(250);
    vi.stubEnv("NOTIFICATIONS_POLL_SECONDS", "0");
    expect(appConfigFromEnvironment().notificationPollMs).toBeUndefined();
});

it("sends pushes through FCM with a key, to the key's project unless another is set", () => {
    expect(appConfigFromEnvironment().fcm).toBeUndefined();
    vi.stubEnv("FCM_SERVICE_ACCOUNT_KEY", "");
    expect(appConfigFromEnvironment().fcm).toBeUndefined();

    vi.stubEnv("FCM_SERVICE_ACCOUNT_KEY", "/keys/fcm.json");
    vi.stubEnv("FCM_PROJECT_ID", "");
    expect(appConfigFromEnvironment().fcm).toEqual({ serviceAccountKeyPath: "/keys/fcm.json" });

    vi.stubEnv("FCM_PROJECT_ID", "my-game-1a2b3");
    expect(appConfigFromEnvironment().fcm).toMatchObject({ projectId: "my-game-1a2b3" });
});

it("refuses an FCM_PROJECT_ID that has no key", () => {
    vi.stubEnv("FCM_PROJECT_ID", "my-game");
    expect(() => appConfigFromEnvironment()).toThrow(
        "FCM_PROJECT_ID needs FCM_SERVICE_ACCOUNT_KEY, the key to send with"
    );
});

it("turns the event freeze loop off with EVENT_FREEZE_POLL_SECONDS=0", () => {
    vi.stubEnv("EVENT_FREEZE_POLL_SECONDS", "0");

    expect(appConfigFromEnvironment().eventFreezePollMs).toBeUndefined();
});

it("turns the arrivals worker off with ARRIVALS_POLL_SECONDS=0", () => {
    vi.stubEnv("ARRIVALS_POLL_SECONDS", "0");

    expect(appConfigFromEnvironment().arrivalsPollMs).toBeUndefined();
});

it("lets two servers be no further apart than the rules allow, with nothing set", () => {
    // One ahead of the database's clock, the other behind it.
    expect(2 * appConfigFromEnvironment().maxClockDifferenceMs!).toBe(MAX_CLOCK_DIFFERENCE_MS);
});

it("takes MAX_CLOCK_DIFFERENCE_SECONDS, and compares no clocks with 0", () => {
    vi.stubEnv("MAX_CLOCK_DIFFERENCE_SECONDS", "1.5");
    expect(appConfigFromEnvironment().maxClockDifferenceMs).toBe(1500);

    vi.stubEnv("MAX_CLOCK_DIFFERENCE_SECONDS", "0");
    expect(appConfigFromEnvironment().maxClockDifferenceMs).toBeUndefined();
});

it.each([
    ["DATABASE_POOL_SIZE", "ten"],
    ["DATABASE_POOL_SIZE", "1"],
    // Background work may hold two connections, one in each of its lanes.
    ["DATABASE_POOL_SIZE", "2"],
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
    // A deletion is due on a day, and none waits backwards or for years.
    ["ACCOUNT_DELETION_GRACE_DAYS", "-1"],
    ["ACCOUNT_DELETION_GRACE_DAYS", "0.5"],
    ["ACCOUNT_DELETION_GRACE_DAYS", "366"],
    ["ACCOUNT_DELETION_GRACE_DAYS", "two weeks"],
    ["EVENT_FREEZE_POLL_SECONDS", "-1"],
    ["EVENT_FREEZE_POLL_SECONDS", "often"],
    ["ARRIVALS_POLL_SECONDS", "-1"],
    ["ARRIVALS_POLL_SECONDS", "1s"],
    // A server that never checks would serve an outdated pack for good.
    ["PACK_ACTIVE_CHECK_SECONDS", "0"],
    ["PACK_ACTIVE_CHECK_SECONDS", "5s"],
    ["PACK_ACTIVE_CHECK_SECONDS", "-1"],
    ["MAX_CLOCK_DIFFERENCE_SECONDS", "-1"],
    ["MAX_CLOCK_DIFFERENCE_SECONDS", "5s"],
    ["NOTIFICATIONS_POLL_SECONDS", "-1"],
    ["NOTIFICATIONS_POLL_SECONDS", "often"],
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

describe.each([
    ["PACK_ALLOW_DOWNGRADE", "allowPackDowngrade"],
    ["PACK_ALLOW_ID_REMOVAL", "allowPackIdRemoval"],
    ["PACK_ALLOW_TIME_CHANGE", "allowPackTimeChange"],
])("%s", (name, setting) => {
    it.each([
        [undefined, false],
        ["", false],
        ["false", false],
        ["true", true],
    ])("reads %j", (value, allowed) => {
        vi.stubEnv(name, value);

        expect(appConfigFromEnvironment()).toMatchObject({ [setting]: allowed });
    });

    it.each(["1", "yes", "TRUE"])("refuses %j by name", (value) => {
        vi.stubEnv(name, value);

        expect(() => appConfigFromEnvironment()).toThrow(
            `${name} must be "true" or "false"; got "${value}"`
        );
    });

    it.each(["production", "Production", "PRODUCTION", " production "])(
        "is refused with NODE_ENV=%j, unless it is off",
        (nodeEnv) => {
            vi.stubEnv("NODE_ENV", nodeEnv);
            vi.stubEnv(name, "false");
            expect(appConfigFromEnvironment()).toMatchObject({ [setting]: false });

            vi.stubEnv(name, "true");
            expect(() => appConfigFromEnvironment()).toThrow(
                `${name} must not be "true" with NODE_ENV=production`
            );
        }
    );
});

it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["true", true],
])("reads DEV_AUTH=%s", (value, devAuth) => {
    vi.stubEnv("DEV_AUTH", value);

    expect(appConfigFromEnvironment()).toMatchObject({ devAuth });
});

it.each(["1", "yes", "TRUE", " true"])("refuses DEV_AUTH=%s by name", (value) => {
    vi.stubEnv("DEV_AUTH", value);

    expect(() => appConfigFromEnvironment()).toThrow(
        `DEV_AUTH must be "true" or "false"; got "${value}"`
    );
});

it.each(["Production", "PRODUCTION", " production\n"])(
    "refuses DEV_AUTH with NODE_ENV=%j",
    (nodeEnv) => {
        vi.stubEnv("NODE_ENV", nodeEnv);
        vi.stubEnv("DEV_AUTH", "true");

        expect(() => appConfigFromEnvironment()).toThrow(
            'DEV_AUTH must not be "true" with NODE_ENV=production'
        );
    }
);

it("refuses DEV_AUTH in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEV_AUTH", "false");
    expect(appConfigFromEnvironment()).toMatchObject({ devAuth: false });

    vi.stubEnv("DEV_AUTH", "true");
    expect(() => appConfigFromEnvironment()).toThrow(
        'DEV_AUTH must not be "true" with NODE_ENV=production'
    );
});

it.each([
    [undefined, false],
    ["false", false],
    ["true", true],
])("reads IDENTITY_FAKE=%s", (value, identityFake) => {
    vi.stubEnv("IDENTITY_FAKE", value);

    expect(appConfigFromEnvironment()).toMatchObject({ identityFake });
});

it("refuses IDENTITY_FAKE in production, and anything but true and false", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("IDENTITY_FAKE", "true");
    expect(() => appConfigFromEnvironment()).toThrow(
        'IDENTITY_FAKE must not be "true" with NODE_ENV=production'
    );

    vi.stubEnv("IDENTITY_FAKE", "1");
    expect(() => appConfigFromEnvironment()).toThrow(
        'IDENTITY_FAKE must be "true" or "false"; got "1"'
    );
});

it.each([
    [undefined, false],
    ["", false],
    ["0", false],
    ["1", true],
])("reads RECEIPTS_FAKE=%s", (value, receiptsFake) => {
    vi.stubEnv("RECEIPTS_FAKE", value);

    expect(appConfigFromEnvironment()).toMatchObject({ receiptsFake });
});

it.each(["true", "false", "yes", " 1"])("refuses RECEIPTS_FAKE=%s by name", (value) => {
    vi.stubEnv("RECEIPTS_FAKE", value);

    expect(() => appConfigFromEnvironment()).toThrow(
        `RECEIPTS_FAKE must be "1" or "0"; got "${value}"`
    );
});

it.each(["production", "Production", " production\n"])(
    "refuses fake receipts with NODE_ENV=%j",
    (nodeEnv) => {
        vi.stubEnv("NODE_ENV", nodeEnv);
        vi.stubEnv("RECEIPTS_FAKE", "0");
        expect(appConfigFromEnvironment()).toMatchObject({ receiptsFake: false });

        vi.stubEnv("RECEIPTS_FAKE", "1");
        expect(() => appConfigFromEnvironment()).toThrow(
            'RECEIPTS_FAKE must not be "1" with NODE_ENV=production'
        );
    }
);

describe("without DEV_AUTH, AUTH_SECRET", () => {
    it.each([
        ["unset", undefined, "AUTH_SECRET must be set unless DEV_AUTH is true"],
        ["empty", "", "AUTH_SECRET must be set unless DEV_AUTH is true"],
        ["blank", "   ", "AUTH_SECRET must not be blank"],
        ["blank and long", " ".repeat(40), "AUTH_SECRET must not be blank"],
        [
            "31 characters",
            "x".repeat(31),
            "AUTH_SECRET must have at least 32 characters besides spaces at its ends unless DEV_AUTH is true",
        ],
        [
            "31 spaces and a letter",
            `${" ".repeat(31)}x`,
            "AUTH_SECRET must have at least 32 characters besides spaces at its ends unless DEV_AUTH is true",
        ],
    ])("stops the boot when %s", (_case, value, message) => {
        vi.stubEnv("AUTH_SECRET", value);

        expect(() => appConfigFromEnvironment()).toThrow(message);
    });

    it("never shows the secret in its message", () => {
        vi.stubEnv("AUTH_SECRET", "hunter2");

        expect(() => appConfigFromEnvironment()).toThrow(/^AUTH_SECRET must have/);
        expect(() => appConfigFromEnvironment()).not.toThrow(/hunter2/);
    });

    it("is taken from 32 characters besides the spaces at its ends on, as it is", () => {
        vi.stubEnv("AUTH_SECRET", ` ${"x".repeat(32)} `);

        expect(appConfigFromEnvironment().authSecret).toBe(` ${"x".repeat(32)} `);
    });
});

describe("with DEV_AUTH, AUTH_SECRET", () => {
    beforeEach(() => vi.stubEnv("DEV_AUTH", "true"));

    it.each([undefined, ""])("is dev-secret when it is %j", (value) => {
        vi.stubEnv("AUTH_SECRET", value);

        expect(appConfigFromEnvironment().authSecret).toBe("dev-secret");
    });

    it("may be short", () => {
        vi.stubEnv("AUTH_SECRET", "test");

        expect(appConfigFromEnvironment().authSecret).toBe("test");
    });

    it("stops the boot when it is blank", () => {
        vi.stubEnv("AUTH_SECRET", "   ");

        expect(() => appConfigFromEnvironment()).toThrow("AUTH_SECRET must not be blank");
    });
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

describe("the limits on signing in", () => {
    it("keep their defaults when unset, and trust no proxy", () => {
        expect(appConfigFromEnvironment()).toMatchObject({
            authRequestsPerMinutePerIp: undefined,
            authNewAccountsPerHourPerIp: undefined,
            trustProxy: undefined,
        });
    });

    it("are read as whole numbers, 0 turning one off", () => {
        vi.stubEnv("AUTH_REQUESTS_PER_MINUTE_PER_IP", "0");
        vi.stubEnv("AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP", "500");

        expect(appConfigFromEnvironment()).toMatchObject({
            authRequestsPerMinutePerIp: 0,
            authNewAccountsPerHourPerIp: 500,
        });
    });

    it.each([
        ["AUTH_REQUESTS_PER_MINUTE_PER_IP", "-1"],
        ["AUTH_REQUESTS_PER_MINUTE_PER_IP", "2.5"],
        ["AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP", "lots"],
    ])("stop the boot for %s=%s", (name, value) => {
        vi.stubEnv(name, value);

        expect(() => appConfigFromEnvironment()).toThrow(`${name} must be a whole number`);
    });
});

describe("the budgets of each account", () => {
    it("keep their defaults when unset", () => {
        expect(appConfigFromEnvironment()).toMatchObject({
            rateLimitWritesPerSecond: undefined,
            rateLimitWritesBurst: undefined,
            rateLimitReadsPerSecond: undefined,
            rateLimitReadsBurst: undefined,
        });
    });

    it("are read as whole numbers, 0 per second turning one off", () => {
        vi.stubEnv("RATE_LIMIT_WRITES_PER_SECOND", "0");
        vi.stubEnv("RATE_LIMIT_WRITES_BURST", "1");
        vi.stubEnv("RATE_LIMIT_READS_PER_SECOND", "1000");
        vi.stubEnv("RATE_LIMIT_READS_BURST", "1000000");

        expect(appConfigFromEnvironment()).toMatchObject({
            rateLimitWritesPerSecond: 0,
            rateLimitWritesBurst: 1,
            rateLimitReadsPerSecond: 1000,
            rateLimitReadsBurst: 1_000_000,
        });
    });

    it.each([
        ["RATE_LIMIT_WRITES_PER_SECOND", "-1"],
        ["RATE_LIMIT_WRITES_PER_SECOND", "2.5"],
        ["RATE_LIMIT_WRITES_PER_SECOND", "1001"],
        ["RATE_LIMIT_WRITES_BURST", "0"],
        ["RATE_LIMIT_WRITES_BURST", " "],
        ["RATE_LIMIT_READS_PER_SECOND", "many"],
        ["RATE_LIMIT_READS_BURST", "1000001"],
        ["RATE_LIMIT_READS_BURST", "1e3x"],
    ])("stop the boot for %s=%s", (name, value) => {
        vi.stubEnv(name, value);

        expect(() => appConfigFromEnvironment()).toThrow(`${name} must be a whole number`);
    });
});

describe("TRUST_PROXY", () => {
    it.each([
        ["0", undefined],
        ["", undefined],
        ["2", 2],
        ["loopback", ["loopback"]],
        [
            " 10.0.0.0/8, 192.168.1.5 ,fd00::/8,uniquelocal",
            ["10.0.0.0/8", "192.168.1.5", "fd00::/8", "uniquelocal"],
        ],
    ])("reads %j", (value, trustProxy) => {
        vi.stubEnv("TRUST_PROXY", value);

        expect(appConfigFromEnvironment().trustProxy).toEqual(trustProxy);
    });

    it.each([
        "true",
        "*",
        "0.0.0.0/0",
        "10.0.0.1, ::/0",
        "::ffff:0.0.0.0/96",
        "::ffff:0:0/96",
        "0.0.0.0/1,128.0.0.0/1",
        "128.0.0.0/1, 0.0.0.0/2, 64.0.0.0/2",
        "0.0.0.0/1, ::ffff:128.0.0.0/97",
        "0.0.0.0/1, 128.0.0.0/2, 192.0.0.0/3, 224.0.0.0/3",
        "::/1, 8000::/1",
        "2000::/3",
        "2000::/4, 3000:0:0:0:0:0:0:0/4",
    ])("refuses %j, which would believe any address a client names", (value) => {
        vi.stubEnv("TRUST_PROXY", value);

        expect(() => appConfigFromEnvironment()).toThrow(
            "TRUST_PROXY must not believe every address"
        );
    });

    it.each([
        "0.0.0.0/1",
        "0.0.0.0/1, 128.0.0.0/2, 192.0.0.0/3",
        "::ffff:0.0.0.0/97, 10.0.0.0/8",
        "::ffff:0:0/95",
        "::/3",
        "2000::/4, 3000::/5",
        "10.0.0.0/8, 172.16.0.0/12, fd00::/8, uniquelocal, loopback",
    ])("takes %j, which leaves addresses out", (value) => {
        vi.stubEnv("TRUST_PROXY", value);

        expect(appConfigFromEnvironment().trustProxy).toHaveLength(value.split(",").length);
    });

    it.each(["false", "11", "proxy.example.com", "10.0.0.0/33", "10.0.0.0/8/1", "1, 10.0.0.1"])(
        "refuses %j",
        (value) => {
            vi.stubEnv("TRUST_PROXY", value);

            expect(() => appConfigFromEnvironment()).toThrow("TRUST_PROXY must be");
        }
    );
});

describe("GOOGLE_CLIENT_IDS and APPLE_CLIENT_IDS", () => {
    it.each([undefined, "", " ", " , ,"])("leave the providers off as %j", (value) => {
        vi.stubEnv("GOOGLE_CLIENT_IDS", value);
        vi.stubEnv("APPLE_CLIENT_IDS", value);

        const config = appConfigFromEnvironment();
        expect(config.googleSignIn).toBeUndefined();
        expect(config.appleSignIn).toBeUndefined();
    });

    it("take every client id, trimmed, once", () => {
        vi.stubEnv(
            "GOOGLE_CLIENT_IDS",
            " 1234-web.apps.googleusercontent.com , 1234-ios.apps.googleusercontent.com,,1234-web.apps.googleusercontent.com"
        );
        vi.stubEnv("APPLE_CLIENT_IDS", "com.example.game, com.example.game.web ");

        expect(appConfigFromEnvironment()).toMatchObject({
            googleSignIn: {
                clientIds: [
                    "1234-web.apps.googleusercontent.com",
                    "1234-ios.apps.googleusercontent.com",
                ],
            },
            appleSignIn: { clientIds: ["com.example.game", "com.example.game.web"] },
        });
    });

    it.each([
        ["GOOGLE_CLIENT_IDS", "com.example.game"],
        ["GOOGLE_CLIENT_IDS", "1234-web.apps.googleusercontent.com;1234-ios"],
        ["GOOGLE_CLIENT_IDS", "1234-web.apps.googleusercontent.com, GOCSPX-secret"],
        ["GOOGLE_CLIENT_IDS", "1234 web.apps.googleusercontent.com"],
        ["APPLE_CLIENT_IDS", "game"],
        ["APPLE_CLIENT_IDS", "1234-web.apps.googleusercontent.com/x"],
        ["APPLE_CLIENT_IDS", "com.example.game com.example.web"],
        ["APPLE_CLIENT_IDS", `com.${"x".repeat(300)}`],
    ])("stop the boot by name for %s=%s", (name, value) => {
        vi.stubEnv(name, value);

        expect(appConfigFromEnvironment).toThrow(name);
    });

    it("never repeat an entry, which may be a secret pasted by mistake", () => {
        vi.stubEnv("GOOGLE_CLIENT_IDS", "1234-web.apps.googleusercontent.com, GOCSPX-secret");

        expect(appConfigFromEnvironment).toThrow("entry 2 isn't one");
        expect(appConfigFromEnvironment).not.toThrow("GOCSPX");
    });
});

describe("APP_STORE_BUNDLE_ID and APPLE_SANDBOX", () => {
    it.each([undefined, ""])("leave the App Store off with the bundle id %j", (value) => {
        vi.stubEnv("APP_STORE_BUNDLE_ID", value);
        vi.stubEnv("APPLE_SANDBOX", "on");

        expect(appConfigFromEnvironment().appStore).toBeUndefined();
    });

    it.each([
        [undefined, false],
        ["", false],
        ["off", false],
        ["on", true],
    ])("turn it on, with the sandbox as APPLE_SANDBOX=%j, also in production", (value, sandbox) => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("APP_STORE_BUNDLE_ID", "com.example.Game-1");
        vi.stubEnv("APPLE_SANDBOX", value);

        // Exactly these: nothing in the environment can name a root certificate.
        expect(appConfigFromEnvironment().appStore).toStrictEqual({
            bundleId: "com.example.Game-1",
            sandbox,
        });
    });

    it.each([
        "game",
        " com.example.game",
        "com.example.*",
        "com.example.game,com.example.two",
        " ",
    ])("stop the boot for the bundle id %j", (value) => {
        vi.stubEnv("APP_STORE_BUNDLE_ID", value);

        expect(appConfigFromEnvironment).toThrow("APP_STORE_BUNDLE_ID must be one bundle id");
    });

    it.each(["true", "ON", "1", " on"])("stop the boot for APPLE_SANDBOX=%j", (value) => {
        vi.stubEnv("APPLE_SANDBOX", value);

        expect(appConfigFromEnvironment).toThrow(
            `APPLE_SANDBOX must be "on" or "off"; got "${value}"`
        );
    });
});

const issuerId = "57246542-96fe-1a63-e053-0824d011072a";
const appleKey = {
    APP_STORE_ISSUER_ID: issuerId,
    APP_STORE_KEY_ID: "2X9R4HXF34",
    APP_STORE_PRIVATE_KEY: "/keys/AuthKey.p8",
};
const stubKey = (values: Record<string, string | undefined>) => {
    vi.stubEnv("APP_STORE_BUNDLE_ID", "com.example.game");
    for (const [name, value] of Object.entries(values)) {
        vi.stubEnv(name, value);
    }
};
const appleKeyNames = Object.keys(appleKey);

describe("the key that asks Apple for refunds", () => {
    it("is read when all three are set", () => {
        stubKey(appleKey);

        expect(appConfigFromEnvironment().appStore).toStrictEqual({
            bundleId: "com.example.game",
            sandbox: false,
            api: { issuerId, keyId: "2X9R4HXF34", privateKeyPath: "/keys/AuthKey.p8" },
        });
    });

    it.each([undefined, ""])("is off when all three are %j", (value) => {
        stubKey(Object.fromEntries(appleKeyNames.map((name) => [name, value])));

        expect(appConfigFromEnvironment().appStore).not.toHaveProperty("api");
    });

    it.each(
        appleKeyNames.flatMap((name) => [undefined, ""].map((value) => [name, value] as const))
    )("stops the boot without %s (%j)", (name, value) => {
        stubKey({ ...appleKey, [name]: value });

        expect(appConfigFromEnvironment).toThrow(`go together: ${name} missing`);
    });

    it("stops the boot with only one, and names the others", () => {
        stubKey({ APP_STORE_KEY_ID: appleKey.APP_STORE_KEY_ID });

        expect(appConfigFromEnvironment).toThrow(
            "APP_STORE_ISSUER_ID and APP_STORE_PRIVATE_KEY missing"
        );
    });

    it("stops the boot without the app's bundle id", () => {
        stubKey(appleKey);
        vi.stubEnv("APP_STORE_BUNDLE_ID", "");

        expect(appConfigFromEnvironment).toThrow("needs APP_STORE_BUNDLE_ID");
    });

    it.each([
        ["APP_STORE_ISSUER_ID", "2X9R4HXF34"],
        ["APP_STORE_ISSUER_ID", ` ${issuerId}`],
        ["APP_STORE_KEY_ID", issuerId],
        ["APP_STORE_KEY_ID", "-----BEGIN PRIVATE KEY-----"],
    ])("stops the boot for a wrong %s, and doesn't repeat it", (name, value) => {
        stubKey({ ...appleKey, [name]: value });

        expect(appConfigFromEnvironment).toThrow(`${name} must be`);
        expect(appConfigFromEnvironment).not.toThrow(value.trim());
    });
});
