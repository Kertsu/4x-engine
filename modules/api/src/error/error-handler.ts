import { DomainError, ServerBusy, type ErrorKind } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

/** HTTP is an API concern, so the mapping lives here; core only says what kind of failure it is. */
const STATUS_BY_KIND: Record<ErrorKind, StatusCodes> = {
    invalid: StatusCodes.BAD_REQUEST,
    unauthorized: StatusCodes.UNAUTHORIZED,
    forbidden: StatusCodes.FORBIDDEN,
    not_found: StatusCodes.NOT_FOUND,
    conflict: StatusCodes.CONFLICT,
    rate_limited: StatusCodes.TOO_MANY_REQUESTS,
    unavailable: StatusCodes.SERVICE_UNAVAILABLE,
    internal: StatusCodes.INTERNAL_SERVER_ERROR,
};

/** When a client that got a 503 may try again. */
const RETRY_AFTER_SECONDS = 2;

/**
 * Answers a domain error with its code, its details and the status of its kind (a 503 also says
 * when to try again, and SERVER_BUSY logs which limit was hit), a request that fails
 * validation with BAD_REQUEST, and anything else with INTERNAL after logging it.
 */
export function registerErrorHandler(app: FastifyInstance) {
    app.setErrorHandler((error, request, reply) => {
        if (error instanceof DomainError) {
            if (error instanceof ServerBusy) {
                request.log.warn({ reason: error.reason, err: error.cause }, "server busy");
            }
            if (error.kind === "unavailable") {
                reply.header("retry-after", RETRY_AFTER_SECONDS);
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

        app.log.error(error);
        return reply.status(StatusCodes.INTERNAL_SERVER_ERROR).send({ error: "INTERNAL" });
    });
}
