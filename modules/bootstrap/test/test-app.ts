import type { ApiOptions } from "@4x-engine/api";
import type { AuthSettings } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

import { createApp as createRealApp } from "../src/app.js";

/** Ten years: longer than any jump of a test's clock, so a test signs in once. */
const TEST_LIFETIME_DAYS = 3650;

/**
 * Sessions for services that a test builds itself, with tokens that outlast the test, and that
 * maintenance doesn't delete as expired. Tests create their accounts with `POST /accounts`.
 */
export const TEST_AUTH = {
    secret: "test",
    devAuth: true,
    accessTokenTtlSeconds: TEST_LIFETIME_DAYS * 24 * 60 * 60,
    refreshTokenTtlDays: TEST_LIFETIME_DAYS,
} satisfies AuthSettings;

/**
 * Options for a server that a test builds itself with `buildApi`: it limits no account, as
 * `createAppAsSent` doesn't, since some tests send many requests at once.
 */
export const TEST_API = { accountRateLimits: { writes: null, reads: null } } satisfies ApiOptions;

/** The server as a client that never repeats itself sees it: each request gets a key of its own. */
export async function createApp(
    ...options: Parameters<typeof createRealApp>
): Promise<FastifyInstance> {
    return withActionKeys(await createAppAsSent(...options));
}

/**
 * The server, with requests as the test sends them. Its sessions and tokens outlast the test, it
 * creates accounts with `POST /accounts`, and it limits no address and no account, since every
 * request of a test comes from the same address, and some send many at once, unless `config` says
 * otherwise.
 */
export function createAppAsSent(
    config: Parameters<typeof createRealApp>[0],
    ...options: Parameters<typeof createRealApp> extends [unknown, ...infer Rest] ? Rest : never
): Promise<FastifyInstance> {
    const { accessTokenTtlSeconds, refreshTokenTtlDays, devAuth } = TEST_AUTH;

    return createRealApp(
        {
            accessTokenTtlSeconds,
            refreshTokenTtlDays,
            devAuth,
            authRequestsPerMinutePerIp: 0,
            authNewAccountsPerHourPerIp: 0,
            rateLimitWritesPerSecond: 0,
            rateLimitReadsPerSecond: 0,
            ...config,
        },
        ...options
    );
}

/** Gives each request without an `Idempotency-Key` a new one, so that tests needn't name them. */
export function withActionKeys(app: FastifyInstance): FastifyInstance {
    app.addHook("onRequest", async ({ raw }) => {
        raw.headers["idempotency-key"] ??= crypto.randomUUID();
    });

    return app;
}
