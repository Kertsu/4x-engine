import { createHash } from "node:crypto";

import type { Services } from "@4x-engine/application";
import { ActionErrors } from "@4x-engine/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { CallerResolver } from "../security/caller-resolver.js";

const CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The changing routes that take no key, each with what makes sending it twice safe without one. */
const ROUTES_WITHOUT_KEY = new Map([
    ["POST /accounts", "there is no account yet to keep a key for"],
    // Its answer is new tokens, which must never be saved.
    [
        "POST /auth/sign-in",
        "a second copy signs in again to the same account, as another device would",
    ],
    // Its answer is new tokens, which must never be saved; a repeat ends the session.
    ["POST /auth/refresh", "the first copy spends the refresh token, so a second ends the session"],
    // A key would never answer a repeat: the session it ended is checked before the key.
    ["POST /auth/logout", "a second copy finds the session revoked, and changes nothing"],
    [
        "POST /auth/sign-out-everywhere",
        "a second copy finds the session revoked, and changes nothing",
    ],
    // As for logout: it ends the session it came with.
    [
        "POST /accounts/me/deletion",
        "a second copy finds the session revoked; asked again later, it keeps the first date",
    ],
    ["DELETE /accounts/me/deletion", "a second copy finds no deletion, and changes nothing"],
    ["POST /bases/:baseId/receipts", "the store's transaction id already grants a receipt once"],
    [
        "POST /bases/:baseId/chat/:kind/read",
        "a mark only moves forward, so a second copy finds it there and changes nothing",
    ],
    [
        "POST /bases/:baseId/chat/direct/:otherBaseId/read",
        "a mark only moves forward, so a second copy finds it there and changes nothing",
    ],
    ["POST /live/ticket", "a second ticket changes nothing, and the unused one expires"],
]);

/** Routes that aren't a player's: they take a token of their own instead of an account's. */
const PREFIXES_WITHOUT_KEY = ["/admin/", "/maintenance/"];

/** Any UUID. Nothing is read from it, so its version doesn't matter. */
const KeySchema = z.guid("Idempotency-Key must be a UUID");

/**
 * Makes every changing route an action that runs once, however often it is sent. This is where a
 * route gets its key checked, so it must be called before any route is registered. A new route
 * needs nothing for it; one that takes no key is listed above.
 *
 * A request without a key gets `IDEMPOTENCY_KEY_REQUIRED`. A repeat gets the first one's answer
 * with the header `Idempotent-Replayed: true`.
 */
export function requireActionKeys(
    app: FastifyInstance,
    services: Services,
    callers: CallerResolver
) {
    app.addHook("onRoute", (route) => {
        if (![route.method].flat().some((method) => takesKey(method, route.url))) {
            return;
        }

        const { handler } = route;
        route.handler = async function (request, reply) {
            // First, so that a caller without an account learns nothing else. The handler asks
            // again inside the action, which can start no other unit of work: it gets this answer.
            const accountId = await callers.accountIdOf(request);
            const action = { accountId, key: keyOf(request), requestHash: hashOf(request) };

            return services.actions.within(
                action,
                () => void reply.header("idempotent-replayed", "true"),
                async () => handler.call(this, request, reply)
            );
        };
    });
}

function takesKey(method: string, url: string): boolean {
    return (
        CHANGING_METHODS.has(method) &&
        !ROUTES_WITHOUT_KEY.has(`${method} ${url}`) &&
        !PREFIXES_WITHOUT_KEY.some((prefix) => url.startsWith(prefix))
    );
}

function keyOf(request: FastifyRequest): string {
    const header = request.headers["idempotency-key"];
    if (!header) {
        throw ActionErrors.IDEMPOTENCY_KEY_REQUIRED("send a UUID in the Idempotency-Key header");
    }

    return KeySchema.parse(header);
}

/**
 * Tells actions apart by method, path with its query, and body. The order of a JSON object's
 * fields doesn't count, since a client may build the same body again in another order.
 */
function hashOf({ method, url, body }: FastifyRequest): string {
    return createHash("sha256")
        .update(JSON.stringify([method, url, body], sortFields))
        .digest("hex");
}

function sortFields(_key: string, value: unknown): unknown {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return value;
    }

    return Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)));
}
