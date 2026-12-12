import { MS_PER_HOUR, MS_PER_SECOND } from "@4x-engine/core";

import type { AppConfig } from "./app-config.js";

const MS_PER_MINUTE = 60 * MS_PER_SECOND;

const DEFAULT_PORT = "3000";

const DEFAULT_AUTH_SECRET = "dev-secret";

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

/** An environment variable in `unit`s, as milliseconds; undefined when unset or empty. */
function durationEnv(name: string, msPerUnit: number): number | undefined {
    const value = process.env[name];

    return value ? Number(value) * msPerUnit : undefined;
}

/** The server's configuration from its environment variables (see docs/getting-started.md). */
export function appConfigFromEnvironment(): AppConfig {
    const packageName = process.env.GOOGLE_PLAY_PACKAGE_NAME;
    const serviceAccountKeyPath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY;

    return {
        databaseUrl: requireEnv("DATABASE_URL"),
        contentPackDir: requireEnv("CONTENT_PACK"),
        authSecret: requireEnv("AUTH_SECRET", DEFAULT_AUTH_SECRET),
        logger: true,
        maintenanceToken: process.env.MAINTENANCE_TOKEN || undefined,
        adminToken: process.env.ADMIN_TOKEN || undefined,
        receiptsFake: process.env.RECEIPTS_FAKE === "1",
        googlePlay:
            packageName && serviceAccountKeyPath
                ? { packageName, serviceAccountKeyPath }
                : undefined,
        pruneIntervalMs: durationEnv("PRUNE_INTERVAL_MINUTES", MS_PER_MINUTE),
        pruneMarginMs: durationEnv("PRUNE_MARGIN_HOURS", MS_PER_HOUR),
    };
}

export function portFromEnvironment(): number {
    return Number(requireEnv("PORT", DEFAULT_PORT));
}
