import type { FastifyInstance } from "fastify";

import { createApp as createRealApp } from "../src/app.js";

/** The server as a client that never repeats itself sees it: each request gets a key of its own. */
export async function createApp(
    ...options: Parameters<typeof createRealApp>
): Promise<FastifyInstance> {
    return withActionKeys(await createRealApp(...options));
}

/** Gives each request without an `Idempotency-Key` a new one, so that tests needn't name them. */
export function withActionKeys(app: FastifyInstance): FastifyInstance {
    app.addHook("onRequest", async ({ raw }) => {
        raw.headers["idempotency-key"] ??= crypto.randomUUID();
    });

    return app;
}
