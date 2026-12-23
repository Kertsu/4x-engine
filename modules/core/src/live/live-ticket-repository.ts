import type { LiveTicket } from "./live-ticket.js";

export type LiveTicketRepository = {
    create(ticket: LiveTicket): Promise<void>;
    /**
     * Deletes the tickets with these hashes, expired or not, and returns those that still worked
     * at `now`. A ticket another redeemed first is not among them, so a ticket opens one socket at
     * most, also when two servers get it at once.
     */
    redeem(hashes: ReadonlyArray<string>, now: Date): Promise<Array<LiveTicket>>;
    /** Deletes at most `limit` tickets that expired before `before`. Returns how many. */
    pruneExpired(before: Date, limit: number): Promise<number>;
};
