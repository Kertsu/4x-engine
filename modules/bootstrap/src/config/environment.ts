import { MS_PER_DAY, MS_PER_HOUR, MS_PER_SECOND } from "@4x-engine/core";
import { DEFAULT_DATABASE_LIMITS, type DatabaseLimits } from "@4x-engine/persistence";

import type { AppConfig } from "./app-config.js";

const SECONDS_PER_MINUTE = 60;

const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;

/** Shorter than the 30 seconds most hosts wait before they kill the process. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 20 * MS_PER_SECOND;

/** Background work may hold one connection at a time, so a request always has another. */
const MIN_POOL_SIZE = 2;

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

/** How often a server looks for event rankings to freeze, unless configured. */
const DEFAULT_EVENT_FREEZE_POLL_SECONDS = 5;

const DEFAULT_AUTH_SECRET = "dev-secret";

/** A day. A longer one lets a token taken from a device work for days. */
const MAX_ACCESS_TOKEN_TTL_SECONDS = 86_400;

/** Ten years. */
const MAX_REFRESH_TOKEN_TTL_DAYS = 3650;

/** Far more devices than a player has; every new session reads them all. */
const MAX_SESSIONS_PER_ACCOUNT = 100;

/** Every interface, so the server is reachable from outside its container. */
export const LISTEN_HOST = "0.0.0.0";

/** The value of an environment variable, or `fallback`. Throws when neither is set. */
function requireEnv(name: string, fallback?: string): string {
    const value = process.env[name] ?? fallback;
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
 * Whether a switch that only development may use is "true". Throws when it is on in production, and
 * for anything but "true" and "false", so a typo stops the boot.
 */
function developmentSwitchEnv(name: string): boolean {
    const text = process.env[name] || "false";
    if (text !== "true" && text !== "false") {
        throw new Error(`${name} must be "true" or "false"; got "${text}"`);
    }
    if (text === "true" && process.env.NODE_ENV === "production") {
        throw new Error(`${name} must not be "true" with NODE_ENV=production`);
    }

    return text === "true";
}

/** A switch that is "true" or "false"; `fallback` when unset or empty. Throws for anything else. */
function switchEnv(name: string, fallback: boolean): boolean {
    const text = process.env[name];
    if (!text) {
        return fallback;
    }
    if (text !== "true" && text !== "false") {
        throw new Error(`${name} must be "true" or "false"; got "${text}"`);
    }

    return text === "true";
}

/** A comma-separated list, without spaces around entries and without empty ones. */
function listEnv(name: string): Array<string> {
    return (process.env[name] ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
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
    // Never 0: a server that doesn't check would serve an old pack for good.
    const packActiveCheckSeconds =
        numberEnv("PACK_ACTIVE_CHECK_SECONDS", {
            min: MIN_LIMIT_SECONDS,
            max: MAX_LIMIT_SECONDS,
            unit: "seconds",
        }) ?? DEFAULT_PACK_ACTIVE_CHECK_SECONDS;
    const eventHistoryDays = numberEnv("EVENT_HISTORY_DAYS", {
        min: 1,
        max: MAX_HISTORY_DAYS,
        unit: "days",
    });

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
        packActiveCheckMs: packActiveCheckSeconds * MS_PER_SECOND,
        authSecret: requireEnv("AUTH_SECRET", DEFAULT_AUTH_SECRET),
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
        logger: true,
        maintenanceToken: process.env.MAINTENANCE_TOKEN || undefined,
        adminToken: process.env.ADMIN_TOKEN || undefined,
        receiptsFake: process.env.RECEIPTS_FAKE === "1",
        googlePlay:
            packageName && serviceAccountKeyPath
                ? { packageName, serviceAccountKeyPath }
                : undefined,
        pruneIntervalMs:
            pruneIntervalMinutes && pruneIntervalMinutes * SECONDS_PER_MINUTE * MS_PER_SECOND,
        pruneMarginMs: pruneMarginHours === undefined ? undefined : pruneMarginHours * MS_PER_HOUR,
        eventHistoryMs: eventHistoryDays === undefined ? undefined : eventHistoryDays * MS_PER_DAY,
        analytics: {
            enabled: switchEnv("ANALYTICS_ENABLED", true),
            disabledKinds: listEnv("ANALYTICS_DISABLED_KINDS"),
        },
        // 0 turns the loop off, for a server that must not freeze.
        eventFreezePollMs: eventFreezePollSeconds * MS_PER_SECOND || undefined,
    };
}

/** How long a shutdown may take before the process exits anyway. */
export function shutdownTimeoutFromEnvironment(): number {
    return limitEnv("SHUTDOWN_TIMEOUT_SECONDS", DEFAULT_SHUTDOWN_TIMEOUT_MS);
}

export function portFromEnvironment(): number {
    return numberEnv("PORT", { max: MAX_PORT, integer: true }) ?? DEFAULT_PORT;
}
