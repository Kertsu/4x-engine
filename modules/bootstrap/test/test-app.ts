import type { AuthSettings } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

import { createApp as createRealApp } from "../src/app.js";

/** Ten years: longer than any jump of a test's clock, so a test signs in once. */
const TEST_ACCESS_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;

/** Sessions for services that a test builds itself, with tokens that outlast the test. */
export const TEST_AUTH: AuthSettings = {
    secret: "test",
    accessTokenTtlSeconds: TEST_ACCESS_TOKEN_TTL_SECONDS,
};

/** The server as a client that never repeats itself sees it: each request gets a key of its own. */
export async function createApp(
    ...options: Parameters<typeof createRealApp>
): Promise<FastifyInstance> {
    return withActionKeys(await createAppAsSent(...options));
}

/**
 * The server, with requests as the test sends them. Its tokens outlast the test unless `config`
 * says otherwise.
 */
export function createAppAsSent(
    config: Parameters<typeof createRealApp>[0],
    ...options: Parameters<typeof createRealApp> extends [unknown, ...infer Rest] ? Rest : never
): Promise<FastifyInstance> {
    return createRealApp(
        { accessTokenTtlSeconds: TEST_AUTH.accessTokenTtlSeconds, ...config },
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
