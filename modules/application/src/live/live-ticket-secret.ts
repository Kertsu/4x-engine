import { createHash, randomBytes } from "node:crypto";

/** 256 bits: no one guesses that within the ticket's 30 seconds, or ever. */
const SECRET_BYTES = 32;

/** A new ticket, 32 bytes in base64url without padding, and its hash, which is all that is kept. */
export function newLiveTicket(): { ticket: string; hash: string } {
    const ticket = randomBytes(SECRET_BYTES).toString("base64url");

    return { ticket, hash: hashOfLiveTicket(ticket) };
}

/** A plain SHA-256 is enough: the ticket is random, so there is nothing to look up. */
export function hashOfLiveTicket(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
}
