import { isUtf8 } from "node:buffer";

import { safeEquals } from "@4x-engine/application";
import { AdminErrors, CommonErrors } from "@4x-engine/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

const ADMIN_PREFIX = "/admin/";

/** The longest operator name, in code points. */
const MAX_ACTOR_LENGTH = 100;

/** An operator's name, trimmed, as `X-Admin-Actor` gives it. */
export const AdminActorSchema = z
    .string()
    .trim()
    .min(1)
    .refine((name) => Array.from(name).length <= MAX_ACTOR_LENGTH);

/**
 * Asks every admin route, reads too, for `ADMIN_TOKEN`, compared in constant time, and then for
 * the operator's name, before it reads the body. This is the only place that does, so it must be
 * called before any route is registered. A new admin route needs nothing for it but a URL under
 * `/admin/`.
 *
 * A call without the token gets `UNAUTHORIZED`, whatever else it lacks, so it learns nothing more.
 * One without a name gets `ADMIN_ACTOR_REQUIRED` (see `adminActorOf`).
 */
export function guardAdminRoutes(app: FastifyInstance, adminToken: string) {
    const requireOperator = async (request: FastifyRequest) => {
        if (!safeEquals(`Bearer ${adminToken}`, request.headers.authorization ?? "")) {
            throw CommonErrors.UNAUTHORIZED();
        }
        adminActorOf(request);
    };

    app.addHook("onRoute", (route) => {
        if (route.url.startsWith(ADMIN_PREFIX)) {
            route.onRequest = [requireOperator, ...[route.onRequest ?? []].flat()];
        }
    });
}

/**
 * The text a header was sent as. Node reads its bytes as Latin-1, but most clients, such as curl,
 * send UTF-8. Bytes that aren't UTF-8 stay Latin-1, which is what `fetch` sends.
 */
function asSent(header: string): string {
    const bytes = Buffer.from(header, "latin1");

    return isUtf8(bytes) ? bytes.toString("utf8") : header;
}

/**
 * The operator who sends an admin call, by its `X-Admin-Actor` header, as it was sent but trimmed:
 * what admin use cases take first and record as their actor.
 *
 * Throws `ADMIN_ACTOR_REQUIRED` when the header is missing, sent twice, empty, or longer than
 * 100 characters.
 */
export function adminActorOf(request: FastifyRequest): string {
    // Node joins a header sent twice into one value, so count what was sent. A request made by
    // `inject` has no `headersDistinct`; its headers keep what was sent twice as a list.
    const sent =
        request.raw.headersDistinct?.["x-admin-actor"] ??
        [request.headers["x-admin-actor"] ?? []].flat();
    const parsed = AdminActorSchema.safeParse(sent.length === 1 ? asSent(sent[0]) : undefined);
    if (!parsed.success) {
        throw AdminErrors.ADMIN_ACTOR_REQUIRED(
            "send the operator's name, 1 to 100 characters, as X-Admin-Actor"
        );
    }

    return parsed.data;
}
