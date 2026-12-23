import type { LightMyRequestResponse } from "fastify";

import { WAIT } from "./test-database.js";

/**
 * Sends an action as a client does: again, with the same key, while the answer is SERVER_BUSY. For
 * tests that make a copy wait for the first one, which it does for about a second: a slow machine
 * may need longer to see it wait. One still refused after WAIT's time returns the refusal.
 */
export async function untilTaken(
    send: () => PromiseLike<LightMyRequestResponse>
): Promise<LightMyRequestResponse> {
    const end = performance.now() + WAIT.timeout;
    for (;;) {
        const answer = await send();
        if (answer.statusCode !== 503 || performance.now() > end) {
            return answer;
        }
    }
}
