import type { SessionRevokeReason } from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type { LivePublisher } from "./live-publisher.js";

/**
 * Session ids in one relay message at most. With the longest reason it stays under 4 KB, well
 * below the size at which the relay sends a message without its data.
 */
export const SESSION_ENDS_PER_MESSAGE = 100;

/** The type of the message that tells the servers that sessions ended. */
export const SESSIONS_ENDED = "sessions.ended";

/** What a message of `SESSIONS_ENDED` holds: never a token. */
export type LiveSessionsEnded = {
    sessionIds: ReadonlyArray<string>;
    reason: SessionRevokeReason;
};

/** A session that ended, and why. */
export type EndedSession = { sessionId: string; reason: SessionRevokeReason };

/**
 * Tells the servers that sessions of the account ended, so that they close those sessions'
 * sockets. The servers read it; no client ever gets it.
 */
export function sessionsTopic(accountId: string): string {
    return `sessions:${accountId}`;
}

/**
 * Has every server close the live sockets of the sessions that `account.sessions-revoked` names,
 * once the revocation has committed. It only asks for that: it reads nothing and locks nothing.
 * The message may be lost; a server finds out when its relay tells it of missed messages, and a
 * socket ends at its access token's expiry in any case.
 */
export function listenForSessionEnds(domainEvents: DomainEventBus, publisher: LivePublisher): void {
    domainEvents.listen("account.sessions-revoked", ({ payload }, context) => {
        const { accountId, sessionIds, reason } = payload;
        // Nothing sends "all", which couldn't tell which sessions started after (accounts.md).
        if (sessionIds === "all") {
            return;
        }

        for (let start = 0; start < sessionIds.length; start += SESSION_ENDS_PER_MESSAGE) {
            const data: LiveSessionsEnded = {
                sessionIds: sessionIds.slice(start, start + SESSION_ENDS_PER_MESSAGE),
                reason,
            };
            // No client reads this topic, so it has no cursor to keep.
            publisher.publishAfterCommit(context, sessionsTopic(accountId), {
                type: SESSIONS_ENDED,
                cursor: 0,
                data,
            });
        }
    });
}
