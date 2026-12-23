import type { LiveService } from "@4x-engine/application";
import type { SignedAccount } from "@4x-engine/core";
import type { FastifyRequest } from "fastify";

import { bearerTokenOf } from "../security/caller-resolver.js";
import { LIVE_PATH } from "./live-upgrades.js";

/** The name of a ticket's parameter; Fastify takes it in any case. */
const TICKET = "ticket";

/**
 * Every ticket a request sent, under any spelling of its key and however often. The URL's size
 * caps how many.
 */
export function ticketsIn(query: unknown): Array<string> {
    if (typeof query !== "object" || query === null) {
        return [];
    }

    return Object.entries(query)
        .filter(([key]) => key.toLowerCase() === TICKET)
        .flatMap(([, value]: [string, unknown]) => [value].flat())
        .filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** Whether a connect gets in by its ticket: a header is used when there is one. */
export function usesTicket(request: FastifyRequest): boolean {
    return bearerTokenOf(request) === null && ticketsIn(request.query).length > 0;
}

/**
 * The account whose genuine ticket a connect to the live socket gets in by, and whether the
 * ticket's time is up, from its signature alone. Null for any other request, for a ticket made up
 * or changed, and for more than one, which opens nothing.
 */
export function ticketAccountOf(request: FastifyRequest, live: LiveService): SignedAccount | null {
    if (request.routeOptions.url !== LIVE_PATH || !usesTicket(request)) {
        return null;
    }
    const tickets = ticketsIn(request.query);

    return tickets.length === 1 ? live.signedAccountOf(tickets[0]) : null;
}
