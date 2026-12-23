import { createHash, randomBytes } from "node:crypto";

import type { Clock, SignedAccount } from "@4x-engine/core";

import { SignedTokens } from "../shared/signed-token.js";

/** 256 bits: no one guesses that within the ticket's 30 seconds, or ever. */
const RANDOM_BYTES = 32;

/** Whose a ticket is, and until when it works, in milliseconds since 1970. */
type Claims = { accountId: string; expiresAt: number };

/**
 * The tickets of the live socket. A ticket holds 32 random bytes, and whose it is with a signature
 * by the server's secret, so a server knows the account without asking the database. That decides
 * only whose budget a connect uses. Whether a ticket opens a socket is up to its row, which every
 * server finds by the ticket's hash, whoever signed it: so a server takes the tickets of one with
 * another secret, or of the version before, which signed none.
 */
export class LiveTickets {
    private readonly tokens: SignedTokens;

    constructor(
        secret: string,
        private readonly clock: Clock
    ) {
        this.tokens = new SignedTokens("live-ticket-v1", secret);
    }

    /** A new ticket, and its hash, which is all that is kept. */
    issue(accountId: string, expiresAt: Date): { ticket: string; hash: string } {
        const ticket = this.tokens.issue({
            accountId,
            expiresAt: expiresAt.getTime(),
            random: randomBytes(RANDOM_BYTES).toString("base64url"),
        });

        return { ticket, hash: hashOfLiveTicket(ticket) };
    }

    /**
     * The account a ticket that a server with this secret signed was issued to, and whether its
     * time is up; null for any other ticket. Reads nothing, so it doesn't say whether the ticket
     * is spent.
     */
    signedAccountOf(ticket: string): SignedAccount | null {
        const claims = this.tokens.read(ticket);

        return isClaims(claims)
            ? {
                  accountId: claims.accountId,
                  expired: this.clock.now().getTime() >= claims.expiresAt,
              }
            : null;
    }
}

/** A plain SHA-256 is enough: the ticket is random, so there is nothing to look up. */
export function hashOfLiveTicket(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
}

/** Only claims this server signed get here, so this guards against a change of format. */
function isClaims(value: unknown): value is Claims {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof Reflect.get(value, "accountId") === "string" &&
        Number.isSafeInteger(Reflect.get(value, "expiresAt"))
    );
}
