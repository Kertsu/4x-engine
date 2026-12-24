import { CatchUpNeeded } from "@4x-engine/application";
import {
    ArrivalPending,
    DomainError,
    RateLimited,
    ServerBusy,
    type ErrorKind,
} from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { getReasonPhrase, StatusCodes } from "http-status-codes";
import { z } from "zod";

/** HTTP is an API concern, so the mapping lives here; core only says what kind of failure it is. */
const STATUS_BY_KIND: Record<ErrorKind, StatusCodes> = {
    invalid: StatusCodes.BAD_REQUEST,
    unauthorized: StatusCodes.UNAUTHORIZED,
    forbidden: StatusCodes.FORBIDDEN,
    not_found: StatusCodes.NOT_FOUND,
    conflict: StatusCodes.CONFLICT,
    rate_limited: StatusCodes.TOO_MANY_REQUESTS,
    update_required: StatusCodes.UPGRADE_REQUIRED,
    upgrade_required: StatusCodes.UPGRADE_REQUIRED,
    unavailable: StatusCodes.SERVICE_UNAVAILABLE,
    internal: StatusCodes.INTERNAL_SERVER_ERROR,
};

/** When a client that got a 503 may try again. */
const RETRY_AFTER_SECONDS = 2;

/** Codes whose client may try again sooner: another server can take the request at once. */
const RETRY_SOONER_SECONDS: Partial<Record<string, number>> = {
    PACK_OUTDATED: 1,
    CLOCK_WRONG: 1,
};

/**
 * Answers a domain error with its code, its details and the status of its kind (a 503 also says
 * when to try again, and SERVER_BUSY logs which limit was hit, ARRIVAL_PENDING what held it up;
 * RATE_LIMITED says when the limit has room again), a request that fails validation with
 * BAD_REQUEST, a request Fastify itself can't take (a body that is too large or isn't JSON) with
 * its status, and anything else with INTERNAL after logging it.
 *
 * Work that read or saved a base past an overdue arrival without catching up (CatchUpNeeded) is a
 * mistake in the code, logged as an error; the player gets ARRIVAL_PENDING, as the worker
 * processes the arrival meanwhile and the next try goes through.
 */
export function registerErrorHandler(app: FastifyInstance) {
    app.setErrorHandler((thrown, request, reply) => {
        let error = thrown;
        if (error instanceof CatchUpNeeded) {
            request.log.error(
                { err: error },
                "work read or saved a base past an overdue arrival without catching up"
            );
            error = new ArrivalPending(RETRY_AFTER_SECONDS);
        }
        if (error instanceof DomainError) {
            if (error instanceof ServerBusy) {
                request.log.warn({ reason: error.reason, err: error.cause }, "server busy");
            }
            if (error instanceof ArrivalPending) {
                request.log.warn({ err: error.cause }, error.reason);
            }
            if (error.kind === "unavailable") {
                reply.header(
                    "retry-after",
                    error instanceof ArrivalPending
                        ? error.retryAfterSeconds
                        : (RETRY_SOONER_SECONDS[error.code] ?? RETRY_AFTER_SECONDS)
                );
            }
            if (error instanceof RateLimited) {
                reply.header("retry-after", error.retryAfterSeconds);
            }

            return reply
                .status(STATUS_BY_KIND[error.kind])
                .send({ ...error.details, error: error.code, message: error.message });
        }
        if (error instanceof z.ZodError) {
            return reply
                .status(StatusCodes.BAD_REQUEST)
                .send({ error: "BAD_REQUEST", message: z.prettifyError(error) });
        }

        if (isRequestError(error)) {
            return reply
                .status(error.statusCode)
                .send({ error: codeOfStatus(error.statusCode), message: error.message });
        }

        app.log.error(error);
        return reply.status(StatusCodes.INTERNAL_SERVER_ERROR).send({ error: "INTERNAL" });
    });
}

/** The 4xx statuses, as numbers to compare a status with. */
const FIRST_CLIENT_ERROR: number = StatusCodes.BAD_REQUEST;
const FIRST_SERVER_ERROR: number = StatusCodes.INTERNAL_SERVER_ERROR;

/** An error Fastify raises for a request it refuses before any route runs. */
function isRequestError(error: unknown): error is { statusCode: number; message: string } {
    return (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code.startsWith("FST_") &&
        "statusCode" in error &&
        typeof error.statusCode === "number" &&
        error.statusCode >= FIRST_CLIENT_ERROR &&
        error.statusCode < FIRST_SERVER_ERROR
    );
}

/** The status's name as an error code: `BAD_REQUEST`, `REQUEST_ENTITY_TOO_LARGE`. */
function codeOfStatus(status: number): string {
    return getReasonPhrase(status)
        .toUpperCase()
        .replaceAll(/[^A-Z]+/g, "_");
}
