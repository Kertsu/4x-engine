import { CommonErrors, type Authenticator, type VerifiedAccess } from "@4x-engine/core";
import type { FastifyRequest } from "fastify";

const BEARER_PREFIX = "Bearer ";

/** The bearer token of a request, or null without one. */
export function bearerTokenOf(request: FastifyRequest): string | null {
    const header = request.headers.authorization ?? "";

    return header.startsWith(BEARER_PREFIX) ? header.slice(BEARER_PREFIX.length) : null;
}

/**
 * Works out who makes a request, from its bearer token, once per request: every later ask gets the
 * same answer without reading the session again. So a request has one identity, and a route that
 * is an action can ask inside it, where no other unit of work may start.
 */
export class CallerResolver {
    private readonly callers = new WeakMap<FastifyRequest, Promise<VerifiedAccess>>();

    constructor(private readonly authenticator: Authenticator) {}

    /**
     * The account and session of the request. Throws `UNAUTHORIZED` without a valid token, and
     * what `Authenticator.verify` throws.
     */
    callerOf(request: FastifyRequest): Promise<VerifiedAccess> {
        let caller = this.callers.get(request);
        if (!caller) {
            caller = this.resolve(request);
            this.callers.set(request, caller);
        }

        return caller;
    }

    /** The account of the request; throws as `callerOf` does. */
    async accountIdOf(request: FastifyRequest): Promise<string> {
        return (await this.callerOf(request)).accountId;
    }

    private async resolve(request: FastifyRequest): Promise<VerifiedAccess> {
        const token = bearerTokenOf(request);
        const caller = token ? await this.authenticator.verify(token) : null;
        if (!caller) {
            throw CommonErrors.UNAUTHORIZED();
        }

        return caller;
    }
}
