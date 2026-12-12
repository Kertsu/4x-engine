import { DomainError, type ErrorKind } from "@4x-engine/core";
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
    internal: StatusCodes.INTERNAL_SERVER_ERROR,
};

/**
 * Answers a domain error with its code and the status of its kind, a request that fails
 * validation with BAD_REQUEST, and anything else with INTERNAL after logging it.
 */
export function registerErrorHandler(app: FastifyInstance) {
    app.setErrorHandler((error, _request, reply) => {
        if (error instanceof DomainError) {
            return reply
                .status(STATUS_BY_KIND[error.kind])
                .send({ error: error.code, message: error.message });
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
