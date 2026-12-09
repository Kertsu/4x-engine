import type { AccountService } from "@4x-engine/application";
import { CommonErrors } from "@4x-engine/core";
import type { FastifyRequest } from "fastify";

const BEARER_PREFIX = "Bearer ";

/** The bearer token of a request, or null without one. */
export function bearerTokenOf(request: FastifyRequest): string | null {
    const header = request.headers.authorization ?? "";

    return header.startsWith(BEARER_PREFIX) ? header.slice(BEARER_PREFIX.length) : null;
}

/** Works out which account makes a request, from its bearer token. */
export class CallerResolver {
    constructor(private readonly accounts: AccountService) {}

    /** Throws `UNAUTHORIZED` for a request without a valid token. */
    async accountIdOf(request: FastifyRequest): Promise<string> {
        const token = bearerTokenOf(request);
        const accountId = token ? await this.accounts.authenticate(token) : null;

        if (!accountId) {
            throw CommonErrors.UNAUTHORIZED();
        }

        return accountId;
    }
}
