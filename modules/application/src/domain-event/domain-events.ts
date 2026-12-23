import type { SessionRevokeReason } from "@4x-engine/core";

/**
 * Every domain event, by type, with its payload. An action publishes them on the bus (see
 * DomainEventBus), and listeners elsewhere react without the action knowing them.
 *
 * A payload holds ids, times and what a listener needs to find the rest in the database, which it
 * reads in the same transaction. Nothing a player couldn't see in game about another base: no army
 * sizes. A new event gets its type here, with who publishes it.
 */
export type DomainEvents = {
    "march.dispatched": MarchDispatched;
    "alliance.member-joined": AllianceMemberJoined;
    "alliance.member-left": AllianceMemberLeft;
    "alliance.disbanded": AllianceDisbanded;
    "account.sessions-revoked": SessionsRevoked;
    "alliance.announcement-posted": AllianceAnnouncementPosted;
};

export type DomainEventType = keyof DomainEvents;

/** An event of `Type`. Without a type, any event: its payload is that of one of the types. */
export type DomainEvent<Type extends DomainEventType = DomainEventType> = {
    type: Type;
    payload: DomainEvents[Type];
};

/**
 * A march has left its base: to a spawn, to gather at a node, to attack a base, or in a rally,
 * leading it or joining it. Published by `POST /bases/:id/marches`, `POST /bases/:id/rallies` and
 * `POST /bases/:id/rallies/:rallyId/join`, once for each march they send.
 */
export type MarchDispatched = {
    marchId: string;
    /** The base that sent it. */
    baseId: string;
    /** The world whose map it walks on: a spawn or node id names one in every world. */
    worldId: string;
    target: { spawnId: string } | { nodeId: string } | { baseId: string };
    /** The rally the march is part of, when it leaves the leader, and whether it leads it. */
    rally: { id: string; launchAt: Date; leads: boolean } | null;
    /** When it reaches the target: lands on a base or a spawn, or starts to gather. */
    arrivesAt: Date;
    /** When it is home again, unless it is recalled. For a march to a node, an estimate. */
    returnsAt: Date;
};

/**
 * A base became a member of an alliance: its founder, or a base whose request was approved.
 * Published by `POST /bases/:id/alliance` and `POST /bases/:id/alliance/approve`, while the
 * alliance's row is locked and after its membership version rose. A way to join that comes later,
 * such as an open join or an invite (#124), publishes it too.
 */
export type AllianceMemberJoined = {
    allianceId: string;
    baseId: string;
    /** When its stint started. */
    at: Date;
};

/**
 * A member left an alliance that goes on, or was kicked from it. Published by
 * `POST /bases/:id/alliance/leave`, `POST /bases/:id/alliance/kick` and the maintenance pass that
 * carries out an account deletion (`completeDeparture`), while the alliance's row is locked and
 * after its membership version rose. The last member's leave publishes `alliance.disbanded`
 * instead.
 */
export type AllianceMemberLeft = {
    allianceId: string;
    baseId: string;
    /** When its stint ended. */
    at: Date;
};

/**
 * A member posted to the alliance's announcements. Published by
 * `POST /bases/:id/alliance/announcements`, while the alliance's row is locked.
 */
export type AllianceAnnouncementPosted = {
    allianceId: string;
    announcementId: string;
};

/**
 * An alliance is gone: its leader disbanded it, or its last member left. Published by
 * `POST /bases/:id/alliance/disband` and `POST /bases/:id/alliance/leave`, while the alliance's
 * row is still locked, so nobody can post in its name or join it meanwhile.
 */
export type AllianceDisbanded = {
    allianceId: string;
    /** When every stint ended. */
    at: Date;
};

/**
 * Sessions of an account have ended, and their tokens stop working at once. Published by
 * `SessionService.revokeSessions`, the one way a session ends, in the transaction that ends them:
 * by `POST /auth/logout`, `POST /auth/sign-out-everywhere`, `POST /auth/refresh` with a spent
 * token, and a new session that ends the others past the limit. Only for sessions that this call
 * ended: a session that had ended before is in no event of it, so two calls at once that end the
 * same session publish it once, and a call that ends none publishes nothing.
 *
 * Its listeners run while the transaction holds the rows of the sessions it ended, and the
 * account's row when the call locked it (a new session and "all" do). Sessions come after bases
 * and alliances in the lock order, so a listener locks neither. One that acts outside the
 * database, such as closing the sessions' live sockets, does it after commit.
 */
export type SessionsRevoked = {
    accountId: string;
    /**
     * Every session this call ended, and no other. A list even when the call ended all of the
     * account's sessions: a session that starts after the commit isn't in it, so a consumer that
     * closes what the list names never closes a later session's socket. Nothing sends "all" (see
     * accounts.md).
     */
    sessionIds: ReadonlyArray<string> | "all";
    reason: SessionRevokeReason;
};
