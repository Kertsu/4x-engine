import { safeEquals } from "@4x-engine/application";
import { AdminErrors, CommonErrors } from "@4x-engine/core";
import type { FastifyRequest } from "fastify";
import { z } from "zod";

/** Throws `UNAUTHORIZED` unless the call's `Authorization` names the admin token. */
export type RequireAdmin = (authorization: string | undefined) => void;

/** The longest operator name, in characters. */
const MAX_ACTOR_LENGTH = 100;

const ActorSchema = z.string().trim().min(1).max(MAX_ACTOR_LENGTH);

/** The check of `ADMIN_TOKEN` that every admin route makes first, in constant time. */
export function adminGuard(adminToken: string): RequireAdmin {
    return (authorization) => {
        if (!safeEquals(`Bearer ${adminToken}`, authorization ?? "")) {
            throw CommonErrors.UNAUTHORIZED();
        }
    };
}

/**
 * The operator who sends an admin call, by its `X-Admin-Actor` header, trimmed: what admin use
 * cases record as their actor. Every admin route that asks for it asks after its token check, so
 * a caller without the token learns nothing more.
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
    const parsed = ActorSchema.safeParse(sent.length === 1 ? sent[0] : undefined);
    if (!parsed.success) {
        throw AdminErrors.ADMIN_ACTOR_REQUIRED(
            "send the operator's name, 1 to 100 characters, as X-Admin-Actor"
        );
    }

    return parsed.data;
}
