import { isIP } from "node:net";

import { MAX_BURST, MAX_REQUESTS_PER_SECOND, type TrustProxy } from "@4x-engine/api";
import { MAX_CLOCK_DIFFERENCE_MS, MS_PER_DAY, MS_PER_HOUR, MS_PER_SECOND } from "@4x-engine/core";
import { DEFAULT_DATABASE_LIMITS, type DatabaseLimits } from "@4x-engine/persistence";

import type { IdTokenConfig } from "../identity/id-token-providers.js";
import type { FcmConfig } from "../notification/fcm-notification-adapter.js";
import type { AppStoreConfig } from "../receipt/app-store-receipt-provider.js";
import type { AppStoreApiConfig } from "../receipt/app-store-refund-history.js";
import type { AppConfig } from "./app-config.js";

const SECONDS_PER_MINUTE = 60;

const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;

/** Shorter than the 30 seconds most hosts wait before they kill the process. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 20 * MS_PER_SECOND;

/**
 * Background work holds at most two connections at a time, one in each of its lanes (see
 * createApp), so a request always has another.
 */
const MIN_POOL_SIZE = 3;

/** One millisecond, the shortest limit Postgres and Node keep. */
const MIN_LIMIT_SECONDS = 0.001;

/** Three weeks. Node's timers and Postgres' limits overflow a few days later. */
const MAX_LIMIT_SECONDS = 1_814_400;

/** A century, far inside what a date can hold. */
const MAX_MARGIN_HOURS = 876_000;

/** As long as MAX_MARGIN_HOURS. */
const MAX_HISTORY_DAYS = 36_500;

/** How often a server checks that its pack is still the active one, unless configured. */
const DEFAULT_PACK_ACTIVE_CHECK_SECONDS = 5;

/**
 * How far a server's clock may be from the database's, unless configured. Half of what the rules
 * allow between two servers, since one may be ahead of the database's clock and the other behind.
 */
const DEFAULT_MAX_CLOCK_DIFFERENCE_SECONDS = MAX_CLOCK_DIFFERENCE_MS / 2 / MS_PER_SECOND;

/** How often a server looks for event rankings to freeze, unless configured. */
const DEFAULT_EVENT_FREEZE_POLL_SECONDS = 5;

/** How often a server looks for due arrivals, unless configured. */
const DEFAULT_ARRIVALS_POLL_SECONDS = 1;

/** How often a server with a notification adapter looks for pushes to send, unless configured. */
const DEFAULT_NOTIFICATIONS_POLL_SECONDS = 2;

/** The signing key with DEV_AUTH=true when AUTH_SECRET is unset or empty. */
const DEV_AUTH_SECRET = "dev-secret";

/**
 * The shortest AUTH_SECRET a server takes without DEV_AUTH. Whoever guesses the secret signs
 * tokens for any session, so a word or a short phrase won't do; 32 random bytes in base64 (44
 * characters, `openssl rand -base64 32`) will.
 */
const MIN_AUTH_SECRET_LENGTH = 32;

/** A day. A longer one lets a token taken from a device work for days. */
const MAX_ACCESS_TOKEN_TTL_SECONDS = 86_400;

/** Ten years. */
const MAX_REFRESH_TOKEN_TTL_DAYS = 3650;

/** Far more devices than a player has; every new session reads them all. */
const MAX_SESSIONS_PER_ACCOUNT = 100;

/** Far more devices than one session has; each socket holds memory on the server. */
const MAX_LIVE_CONNECTIONS_PER_SESSION = 100;

/** A year: longer than any store asks a deletion to take. */
const MAX_ACCOUNT_DELETION_GRACE_DAYS = 365;

/** Far above any limit per address that still holds a stranger back. */
const MAX_AUTH_RATE_LIMIT = 1_000_000;

/** More proxies than any request passes. */
const MAX_TRUSTED_PROXIES = 10;

/** The ranges proxy-addr knows by name: 127.0.0.1/8 and ::1, link-local, and private ranges. */
const TRUSTED_RANGE_NAMES = new Set(["loopback", "linklocal", "uniquelocal"]);

/** The bits of an IPv4 and an IPv6 address, by isIP's answer. */
const ADDRESS_BITS: Record<number, number> = { 4: 32, 6: 128 };

/** The IPv6 bits that come before an IPv4 address in `::ffff:a.b.c.d`, and their value. */
const IPV4_IN_IPV6_BITS = 96n;
const IPV4_MAPPED_PREFIX = 0xff_ffn;

/** Every public IPv6 address: 2000::/3. */
const PUBLIC_IPV6: Interval = [0x2n << 124n, (0x4n << 124n) - 1n];

/** Every IPv4 address. */
const ALL_IPV4: Interval = [0n, (1n << 32n) - 1n];

/** The first and the last address of a range, as numbers. */
type Interval = [bigint, bigint];

/** A UUID of any version and variant: Apple's own example has one that RFC 9562 doesn't know. */
const APP_STORE_ISSUER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Such as `2X9R4HXF34`. */
const APP_STORE_KEY_ID = /^[A-Z0-9]{10}$/;

/** A Google OAuth client id: `<project number>-<letters and digits>.apps.googleusercontent.com`. */
const GOOGLE_CLIENT_ID = /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

/** An App ID (bundle id) or Services ID: a reverse domain name, such as `com.example.game`. */
const APPLE_CLIENT_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Far longer than any client id. */
const MAX_CLIENT_ID_LENGTH = 255;

/** Every interface, so the server is reachable from outside its container. */
export const LISTEN_HOST = "0.0.0.0";

/** The value of an environment variable. Throws when it isn't set. */
function requireEnv(name: string): string {
    const value = process.env[name];
    if (value === undefined) {
        throw new Error(`missing env ${name}`);
    }

    return value;
}

type NumberRange = {
    min?: number;
    max?: number;
    /** What the number counts, for the message: "seconds". */
    unit?: string;
    integer?: boolean;
};

/**
 * A number from the environment; undefined when unset or empty. Throws when it isn't a number in
 * the range, so a typo stops the boot.
 */
function numberEnv(
    name: string,
    { min = 0, max, unit, integer = false }: NumberRange
): number | undefined {
    const text = process.env[name];
    if (!text) {
        return undefined;
    }

    const value = text.trim() === "" ? Number.NaN : Number(text);
    const valid = integer ? Number.isSafeInteger(value) : Number.isFinite(value);
    if (!valid || value < min || (max !== undefined && value > max)) {
        const kind = integer ? "a whole number" : "a number";
        const range = max === undefined ? `${min} or more` : `from ${min} to ${max}`;
        throw new Error(
            `${name} must be ${kind}${unit ? ` of ${unit}` : ""}, ${range}; got "${text}"`
        );
    }

    return value;
}

/**
 * Whether NODE_ENV says production, in any case and with spaces around it, so that a slip of
 * spelling can't turn on what only development may use.
 */
export function isProduction(): boolean {
    return process.env.NODE_ENV?.trim().toLowerCase() === "production";
}

/**
 * Whether a switch that only development may use is `on`; off when unset or empty. Throws when it
 * is on in production, and for anything but `on` and `off`, so a typo stops the boot.
 */
function developmentSwitchEnv(name: string, on = "true", off = "false"): boolean {
    const text = process.env[name] || off;
    if (text !== on && text !== off) {
        throw new Error(`${name} must be "${on}" or "${off}"; got "${text}"`);
    }
    if (text === on && isProduction()) {
        throw new Error(`${name} must not be "${on}" with NODE_ENV=production`);
    }

    return text === on;
}

/**
 * The key that signs access tokens and live tickets. With DEV_AUTH=true it may be unset or empty,
 * which gives "dev-secret". Without, it must be set and have at least MIN_AUTH_SECRET_LENGTH
 * characters besides spaces at its ends, which count for nothing. A blank one is refused either
 * way. The messages never show the secret.
 */
function authSecretEnv(devAuth: boolean): string {
    const secret = process.env.AUTH_SECRET;
    if (!secret) {
        if (devAuth) {
            return DEV_AUTH_SECRET;
        }
        throw new Error("AUTH_SECRET must be set unless DEV_AUTH is true");
    }
    if (secret.trim() === "") {
        throw new Error("AUTH_SECRET must not be blank");
    }
    if (!devAuth && secret.trim().length < MIN_AUTH_SECRET_LENGTH) {
        throw new Error(
            `AUTH_SECRET must have at least ${MIN_AUTH_SECRET_LENGTH} characters besides spaces at its ends unless DEV_AUTH is true`
        );
    }

    return secret;
}

/** A switch that is `on` or `off`; `fallback` when unset or empty. Throws for anything else. */
function switchEnv(name: string, fallback: boolean, on = "true", off = "false"): boolean {
    const text = process.env[name];
    if (!text) {
        return fallback;
    }
    if (text !== on && text !== off) {
        throw new Error(`${name} must be "${on}" or "${off}"; got "${text}"`);
    }

    return text === on;
}

/** A comma-separated list, without spaces around entries and without empty ones. */
function listEnv(name: string): Array<string> {
    return (process.env[name] ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
}

/**
 * The client ids of a provider of ID tokens, from a comma-separated list; undefined when it is
 * unset or empty, which leaves the provider off. Throws for an entry that isn't a client id of the
 * provider, naming the variable, so a typo or a pasted secret stops the boot.
 */
function clientIdsEnv(name: string, pattern: RegExp, example: string): IdTokenConfig | undefined {
    const clientIds = [...new Set(listEnv(name))];
    if (clientIds.length === 0) {
        return undefined;
    }
    const wrong = clientIds.find(
        (clientId) => clientId.length > MAX_CLIENT_ID_LENGTH || !pattern.test(clientId)
    );
    if (wrong !== undefined) {
        throw new Error(
            `${name} must be a comma-separated list of client ids such as "${example}"; entry ${clientIds.indexOf(wrong) + 1} isn't one`
        );
    }

    return { clientIds };
}

/**
 * The App Store's purchases, on with APP_STORE_BUNDLE_ID. APPLE_SANDBOX may be on in production
 * too, since Apple's review of an app buys in the sandbox. Throws for a bundle id that can't be
 * one, for a switch that is neither on nor off, also while the App Store is off, and for a wrong
 * or lonely part of the API's key (see appStoreApiEnv).
 */
function appStoreEnv(): AppStoreConfig | undefined {
    const sandbox = switchEnv("APPLE_SANDBOX", false, "on", "off");
    const bundleId = process.env.APP_STORE_BUNDLE_ID;
    const api = appStoreApiEnv();
    if (!bundleId) {
        if (api) {
            throw new Error("APP_STORE_ISSUER_ID needs APP_STORE_BUNDLE_ID, the app it asks for");
        }
        return undefined;
    }
    if (bundleId.length > MAX_CLIENT_ID_LENGTH || !APPLE_CLIENT_ID.test(bundleId)) {
        throw new Error('APP_STORE_BUNDLE_ID must be one bundle id such as "com.example.game"');
    }

    return api ? { bundleId, sandbox, api } : { bundleId, sandbox };
}

/**
 * The key that asks Apple for refunds: all three variables or none. Throws for one or two, and for
 * ids that can't be ones. No message repeats a value, since a wrong one may be a key.
 */
function appStoreApiEnv(): AppStoreApiConfig | undefined {
    const variables = {
        APP_STORE_ISSUER_ID: process.env.APP_STORE_ISSUER_ID,
        APP_STORE_KEY_ID: process.env.APP_STORE_KEY_ID,
        APP_STORE_PRIVATE_KEY: process.env.APP_STORE_PRIVATE_KEY,
    };
    const missing = Object.entries(variables).flatMap(([name, value]) => (value ? [] : [name]));
    const {
        APP_STORE_ISSUER_ID: issuerId,
        APP_STORE_KEY_ID: keyId,
        APP_STORE_PRIVATE_KEY: privateKeyPath,
    } = variables;
    if (missing.length === Object.keys(variables).length) {
        return undefined;
    }
    if (!issuerId || !keyId || !privateKeyPath) {
        throw new Error(
            `${Object.keys(variables).join(", ")} go together: ${missing.join(" and ")} missing`
        );
    }
    if (!APP_STORE_ISSUER_ID.test(issuerId)) {
        throw new Error("APP_STORE_ISSUER_ID must be the issuer id from App Store Connect, a UUID");
    }
    if (!APP_STORE_KEY_ID.test(keyId)) {
        throw new Error("APP_STORE_KEY_ID must be a key id from App Store Connect, 10 characters");
    }

    return { issuerId, keyId, privateKeyPath };
}

/**
 * Pushes through FCM, on with FCM_SERVICE_ACCOUNT_KEY. Throws for a project id without the key. The
 * adapter checks both values.
 */
function fcmEnv(): FcmConfig | undefined {
    const serviceAccountKeyPath = process.env.FCM_SERVICE_ACCOUNT_KEY;
    const projectId = process.env.FCM_PROJECT_ID || undefined;
    if (!serviceAccountKeyPath) {
        if (projectId) {
            throw new Error("FCM_PROJECT_ID needs FCM_SERVICE_ACCOUNT_KEY, the key to send with");
        }
        return undefined;
    }

    return { serviceAccountKeyPath, projectId };
}

/** A time limit in seconds, as milliseconds. Never 0, which Postgres reads as no limit. */
function limitEnv(name: string, fallbackMs: number): number {
    const seconds = numberEnv(name, {
        min: MIN_LIMIT_SECONDS,
        max: MAX_LIMIT_SECONDS,
        unit: "seconds",
    });

    return seconds === undefined ? fallbackMs : Math.round(seconds * MS_PER_SECOND);
}

/**
 * TRUST_PROXY: unset, empty or 0 for no proxy; a whole number of proxies; or a comma-separated
 * list of their addresses, ranges (`10.0.0.0/8`) and range names. Throws for anything else, and
 * for a value that would believe every address, such as `true` or `0.0.0.0/0`: then any client
 * could name its own address, and get past the limits per address.
 */
function trustProxyEnv(): TrustProxy | undefined {
    const text = process.env.TRUST_PROXY?.trim();
    if (!text || text === "0") {
        return undefined;
    }
    if (/^\d+$/.test(text)) {
        return numberEnv("TRUST_PROXY", {
            max: MAX_TRUSTED_PROXIES,
            unit: "proxies",
            integer: true,
        });
    }

    const entries = listEnv("TRUST_PROXY");
    const everyone = entries.find(
        (entry) => entry === "true" || entry === "*" || /\/0+$/.test(entry)
    );
    if (everyone !== undefined) {
        throw new Error(
            `TRUST_PROXY must not believe every address ("${everyone}"): any client could then name its own; give the number of proxies or their addresses`
        );
    }
    const ipv4: Array<Interval> = [];
    const ipv6: Array<Interval> = [];
    for (const entry of entries) {
        if (TRUSTED_RANGE_NAMES.has(entry)) {
            continue;
        }
        const [address, bits, ...rest] = entry.split("/");
        const maxBits = ADDRESS_BITS[isIP(address)];
        const validBits = bits === undefined || (/^\d+$/.test(bits) && Number(bits) <= maxBits);
        if (!maxBits || !validBits || rest.length > 0) {
            throw new Error(
                `TRUST_PROXY must be a number of proxies, or their addresses, ranges, loopback, linklocal or uniquelocal; got "${entry}"`
            );
        }
        addRange(ipv4, ipv6, address, BigInt(bits ?? maxBits));
    }
    if (covers(ipv4, ALL_IPV4) || covers(ipv6, PUBLIC_IPV6)) {
        throw new Error(
            `TRUST_PROXY must not believe every address ("${entries.join(",")}"): together its ranges hold every IPv4 or every public IPv6 address`
        );
    }

    return entries;
}

/**
 * Adds the range `address/bits` to the IPv4 or the IPv6 ranges, as proxy-addr reads it: a range
 * of `::ffff:a.b.c.d` addresses of at least 96 bits is an IPv4 range, and believes IPv4 clients;
 * a shorter one believes nobody.
 */
function addRange(
    ipv4: Array<Interval>,
    ipv6: Array<Interval>,
    address: string,
    bits: bigint
): void {
    if (isIP(address) === 4) {
        ipv4.push(intervalOf(ipv4Number(address), bits, 32n));
        return;
    }

    const number = ipv6Number(address);
    if (number >> 32n !== IPV4_MAPPED_PREFIX) {
        ipv6.push(intervalOf(number, bits, 128n));
    } else if (bits >= IPV4_IN_IPV6_BITS) {
        ipv4.push(intervalOf(number & ALL_IPV4[1], bits - IPV4_IN_IPV6_BITS, 32n));
    }
}

/** The first and the last address of `number/bits` in a space of `size` bits. */
function intervalOf(number: bigint, bits: bigint, size: bigint): Interval {
    const hostSize = 1n << (size - bits);
    const first = number - (number % hostSize);

    return [first, first + hostSize - 1n];
}

/** Whether the ranges together hold every address of `whole`. */
function covers(ranges: ReadonlyArray<Interval>, [first, last]: Interval): boolean {
    let next = first;
    for (const [start, end] of ranges.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (start > next) {
            break;
        }
        if (end >= next) {
            next = end + 1n;
        }
    }

    return next > last;
}

/** A valid IPv4 address as a number. */
function ipv4Number(address: string): bigint {
    return address.split(".").reduce((number, byte) => (number << 8n) | BigInt(byte), 0n);
}

/** A valid IPv6 address as a number, with `::` filled in and an IPv4 tail as its last 32 bits. */
function ipv6Number(address: string): bigint {
    const [plain] = address.split("%");
    const tailStart = plain.lastIndexOf(":") + 1;
    const tail = plain.slice(tailStart);
    const ipv4Tail = isIP(tail) === 4;
    const text = ipv4Tail ? `${plain.slice(0, tailStart)}0:0` : plain;

    const [head, rest = ""] = text.split("::");
    const headGroups = head === "" ? [] : head.split(":");
    const restGroups = rest === "" ? [] : rest.split(":");
    const missing = 8 - headGroups.length - restGroups.length;
    const groups = [...headGroups, ...Array<string>(missing).fill("0"), ...restGroups];
    const number = groups.reduce((sum, group) => (sum << 16n) | BigInt(`0x${group}`), 0n);

    return ipv4Tail ? number | ipv4Number(tail) : number;
}

function databaseLimitsFromEnvironment(): DatabaseLimits {
    const defaults = DEFAULT_DATABASE_LIMITS;

    return {
        connectionMs: limitEnv("DATABASE_CONNECTION_TIMEOUT_SECONDS", defaults.connectionMs),
        queryMs: limitEnv("DATABASE_QUERY_TIMEOUT_SECONDS", defaults.queryMs),
        lockMs: limitEnv("DATABASE_LOCK_TIMEOUT_SECONDS", defaults.lockMs),
        transactionMs: limitEnv("DATABASE_TRANSACTION_TIMEOUT_SECONDS", defaults.transactionMs),
        longTransactionMs: limitEnv(
            "DATABASE_LONG_TRANSACTION_TIMEOUT_SECONDS",
            defaults.longTransactionMs
        ),
        idleTransactionMs: limitEnv(
            "DATABASE_IDLE_TRANSACTION_TIMEOUT_SECONDS",
            defaults.idleTransactionMs
        ),
    };
}

/** The server's configuration from its environment variables (see docs/getting-started.md). */
export function appConfigFromEnvironment(): AppConfig {
    const packageName = process.env.GOOGLE_PLAY_PACKAGE_NAME;
    const serviceAccountKeyPath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY;
    const pruneIntervalMinutes = numberEnv("PRUNE_INTERVAL_MINUTES", {
        max: MAX_LIMIT_SECONDS / SECONDS_PER_MINUTE,
        unit: "minutes",
    });
    const pruneMarginHours = numberEnv("PRUNE_MARGIN_HOURS", {
        max: MAX_MARGIN_HOURS,
        unit: "hours",
    });
    const eventFreezePollSeconds =
        numberEnv("EVENT_FREEZE_POLL_SECONDS", { max: MAX_LIMIT_SECONDS, unit: "seconds" }) ??
        DEFAULT_EVENT_FREEZE_POLL_SECONDS;
    const arrivalsPollSeconds =
        numberEnv("ARRIVALS_POLL_SECONDS", { max: MAX_LIMIT_SECONDS, unit: "seconds" }) ??
        DEFAULT_ARRIVALS_POLL_SECONDS;
    // Never 0: a server that doesn't check would serve an old pack for good.
    const packActiveCheckSeconds =
        numberEnv("PACK_ACTIVE_CHECK_SECONDS", {
            min: MIN_LIMIT_SECONDS,
            max: MAX_LIMIT_SECONDS,
            unit: "seconds",
        }) ?? DEFAULT_PACK_ACTIVE_CHECK_SECONDS;
    const maxClockDifferenceSeconds =
        numberEnv("MAX_CLOCK_DIFFERENCE_SECONDS", { max: MAX_LIMIT_SECONDS, unit: "seconds" }) ??
        DEFAULT_MAX_CLOCK_DIFFERENCE_SECONDS;
    const notificationsPollSeconds =
        numberEnv("NOTIFICATIONS_POLL_SECONDS", { max: MAX_LIMIT_SECONDS, unit: "seconds" }) ??
        DEFAULT_NOTIFICATIONS_POLL_SECONDS;
    const eventHistoryDays = numberEnv("EVENT_HISTORY_DAYS", {
        min: 1,
        max: MAX_HISTORY_DAYS,
        unit: "days",
    });
    const devAuth = developmentSwitchEnv("DEV_AUTH");

    return {
        databaseUrl: requireEnv("DATABASE_URL"),
        databasePoolSize: numberEnv("DATABASE_POOL_SIZE", {
            min: MIN_POOL_SIZE,
            unit: "connections",
            integer: true,
        }),
        databaseLimits: databaseLimitsFromEnvironment(),
        contentPackDir: requireEnv("CONTENT_PACK"),
        allowPackDowngrade: developmentSwitchEnv("PACK_ALLOW_DOWNGRADE"),
        allowPackIdRemoval: developmentSwitchEnv("PACK_ALLOW_ID_REMOVAL"),
        allowPackTimeChange: developmentSwitchEnv("PACK_ALLOW_TIME_CHANGE"),
        packActiveCheckMs: packActiveCheckSeconds * MS_PER_SECOND,
        // 0 turns the comparison off, for a server that must run with a clock of its own.
        maxClockDifferenceMs: maxClockDifferenceSeconds * MS_PER_SECOND || undefined,
        devAuth,
        identityFake: developmentSwitchEnv("IDENTITY_FAKE"),
        googleSignIn: clientIdsEnv(
            "GOOGLE_CLIENT_IDS",
            GOOGLE_CLIENT_ID,
            "1234-abc.apps.googleusercontent.com"
        ),
        appleSignIn: clientIdsEnv("APPLE_CLIENT_IDS", APPLE_CLIENT_ID, "com.example.game"),
        authSecret: authSecretEnv(devAuth),
        accessTokenTtlSeconds: numberEnv("ACCESS_TOKEN_TTL_SECONDS", {
            min: 1,
            max: MAX_ACCESS_TOKEN_TTL_SECONDS,
            unit: "seconds",
            integer: true,
        }),
        refreshTokenTtlDays: numberEnv("REFRESH_TOKEN_TTL_DAYS", {
            min: 1,
            max: MAX_REFRESH_TOKEN_TTL_DAYS,
            unit: "days",
            integer: true,
        }),
        maxSessionsPerAccount: numberEnv("MAX_SESSIONS_PER_ACCOUNT", {
            min: 1,
            max: MAX_SESSIONS_PER_ACCOUNT,
            unit: "sessions",
            integer: true,
        }),
        accountDeletionGraceDays: numberEnv("ACCOUNT_DELETION_GRACE_DAYS", {
            max: MAX_ACCOUNT_DELETION_GRACE_DAYS,
            unit: "days",
            integer: true,
        }),
        authRequestsPerMinutePerIp: numberEnv("AUTH_REQUESTS_PER_MINUTE_PER_IP", {
            max: MAX_AUTH_RATE_LIMIT,
            unit: "requests",
            integer: true,
        }),
        authNewAccountsPerHourPerIp: numberEnv("AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP", {
            max: MAX_AUTH_RATE_LIMIT,
            unit: "accounts",
            integer: true,
        }),
        rateLimitWritesPerSecond: numberEnv("RATE_LIMIT_WRITES_PER_SECOND", {
            max: MAX_REQUESTS_PER_SECOND,
            unit: "requests",
            integer: true,
        }),
        rateLimitWritesBurst: numberEnv("RATE_LIMIT_WRITES_BURST", {
            min: 1,
            max: MAX_BURST,
            unit: "requests",
            integer: true,
        }),
        rateLimitReadsPerSecond: numberEnv("RATE_LIMIT_READS_PER_SECOND", {
            max: MAX_REQUESTS_PER_SECOND,
            unit: "requests",
            integer: true,
        }),
        rateLimitReadsBurst: numberEnv("RATE_LIMIT_READS_BURST", {
            min: 1,
            max: MAX_BURST,
            unit: "requests",
            integer: true,
        }),
        trustProxy: trustProxyEnv(),
        maintenanceToken: process.env.MAINTENANCE_TOKEN || undefined,
        adminToken: process.env.ADMIN_TOKEN || undefined,
        receiptsFake: developmentSwitchEnv("RECEIPTS_FAKE", "1", "0"),
        googlePlay:
            packageName && serviceAccountKeyPath
                ? { packageName, serviceAccountKeyPath }
                : undefined,
        appStore: appStoreEnv(),
        fcm: fcmEnv(),
        pruneIntervalMs:
            pruneIntervalMinutes && pruneIntervalMinutes * SECONDS_PER_MINUTE * MS_PER_SECOND,
        pruneMarginMs: pruneMarginHours === undefined ? undefined : pruneMarginHours * MS_PER_HOUR,
        eventHistoryMs: eventHistoryDays === undefined ? undefined : eventHistoryDays * MS_PER_DAY,
        analytics: {
            enabled: switchEnv("ANALYTICS_ENABLED", true),
            disabledKinds: listEnv("ANALYTICS_DISABLED_KINDS"),
        },
        live: switchEnv("LIVE_ENABLED", true)
            ? {
                  connectionsPerSession: numberEnv("LIVE_CONNECTIONS_PER_SESSION", {
                      min: 1,
                      max: MAX_LIVE_CONNECTIONS_PER_SESSION,
                      unit: "connections",
                      integer: true,
                  }),
              }
            : undefined,
        // 0 turns the loop off, for a server that must not freeze.
        eventFreezePollMs: eventFreezePollSeconds * MS_PER_SECOND || undefined,
        // 0 turns the loop off, for a server that must not process arrivals.
        arrivalsPollMs: arrivalsPollSeconds * MS_PER_SECOND || undefined,
        // 0 turns the loop off, for a server that must not send.
        notificationPollMs: notificationsPollSeconds * MS_PER_SECOND || undefined,
    };
}

/** How long a shutdown may take before the process exits anyway. */
export function shutdownTimeoutFromEnvironment(): number {
    return limitEnv("SHUTDOWN_TIMEOUT_SECONDS", DEFAULT_SHUTDOWN_TIMEOUT_MS);
}

export function portFromEnvironment(): number {
    return numberEnv("PORT", { max: MAX_PORT, integer: true }) ?? DEFAULT_PORT;
}
