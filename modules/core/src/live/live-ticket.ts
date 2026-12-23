import { MS_PER_SECOND } from "../shared/time.js";

/** How long a ticket for the live socket works: long enough to open the socket, and no more. */
export const LIVE_TICKET_LIFETIME_MS = 30 * MS_PER_SECOND;

/**
 * A single-use way into the live socket, for browsers, which can't send a bearer header there. It
 * stands for the access token it was issued for: the same account and session, and never longer
 * than that token works. Only a hash of it is kept.
 */
export type LiveTicket = {
    /** SHA-256 of the ticket, in hex. */
    hash: string;
    accountId: string;
    sessionId: string;
    /** When the ticket stops working: LIVE_TICKET_LIFETIME_MS after it was issued at most. */
    expiresAt: Date;
    /** When the access token it was issued for expires; a socket it opens closes then. */
    accessExpiresAt: Date;
};

/** When a ticket issued at `now` for a token that expires at `accessExpiresAt` stops working. */
export function liveTicketExpiresAt(now: Date, accessExpiresAt: Date): Date {
    return new Date(Math.min(now.getTime() + LIVE_TICKET_LIFETIME_MS, accessExpiresAt.getTime()));
}
