import type { Amounts, JoinedBy, SessionRevokeReason } from "@4x-engine/core";

/**
 * Every domain event, by type, with its payload. An action publishes them on the bus (see
 * DomainEventBus), and listeners elsewhere react without the action knowing them.
 *
 * A payload holds ids, times and what a listener needs to find the rest in the database, which it
 * reads in the same transaction. Nothing a player couldn't see in game about another base: no army
 * sizes. An event about a base's own affairs may hold what its player sees there, and says so: it
 * is for that player alone. A new event gets its type here, with who publishes it.
 */
export type DomainEvents = {
    "base.founded": BaseFounded;
    "march.dispatched": MarchDispatched;
    "march.recalled": MarchRecalled;
    "scout.landed": ScoutLanded;
    "transfer.landed": TransferLanded;
    "rally.recalled": RallyRecalled;
    "job.scheduled": JobScheduled;
    "alliance.invite-sent": AllianceInviteSent;
    "alliance.invite-ended": AllianceInviteEnded;
    "alliance.request-sent": AllianceRequestSent;
    "alliance.request-ended": AllianceRequestEnded;
    "alliance.requests-dropped": AllianceRequestsDropped;
    "alliance.approver-lost": AllianceApproverLost;
    "alliance.member-joined": AllianceMemberJoined;
    "alliance.member-left": AllianceMemberLeft;
    "alliance.disbanded": AllianceDisbanded;
    "account.sessions-revoked": SessionsRevoked;
    "account.deleted": AccountDeleted;
    "alliance.announcement-posted": AllianceAnnouncementPosted;
};

export type DomainEventType = keyof DomainEvents;

/** An event of `Type`. Without a type, any event: its payload is that of one of the types. */
export type DomainEvent<Type extends DomainEventType = DomainEventType> = {
    type: Type;
    payload: DomainEvents[Type];
};

/**
 * An account founded a base. Published by `POST /bases`, after the base is saved and while the
 * founding holds the locks of its name and its block. Nobody else sees the base before the commit.
 */
export type BaseFounded = {
    baseId: string;
    /** Its home world, for good. */
    homeWorldId: string;
    at: Date;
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
 * A march was called back: on its way, so that it never arrives, or from the node it gathered at.
 * Published by `POST /bases/:id/marches/:marchId/recall`. Not for the marches of a rally
 * (`rally.recalled` for the whole of it), nor for one that turns around because its landing ended
 * safely (docs/arrivals.md). The marches of a deleted account go on.
 */
export type MarchRecalled = {
    marchId: string;
    /** The base that sent it. */
    baseId: string;
    target: MarchDispatched["target"];
};

/**
 * A scout reached a base, which has the `base.scouted` report of it now, also when an alliance or a
 * shield kept it from seeing anything. Published by the landing, which a server's worker or whatever
 * needs one of the two bases processes (docs/arrivals.md). No event for a scout that sets out, as
 * its target can't see it coming, nor for one that is recalled or whose landing ended safely.
 */
export type ScoutLanded = {
    scoutId: string;
    /** The base that sent it. */
    senderBaseId: string;
    targetBaseId: string;
    /** When it was there, however late the landing was processed. */
    arrivesAt: Date;
};

/**
 * A shipment reached its receiver, which has the `transfer.received` report of it now, as its
 * sender has the `transfer.sent` one. Published by the landing, which a server's worker or whatever
 * needs one of the two bases processes (docs/arrivals.md). The landings at one base are published
 * in the order they happen in the game. No event for a shipment that sets out, nor for one that
 * goes back because its landing ended safely.
 */
export type TransferLanded = {
    transferId: string;
    /** The base that sent it. */
    fromBaseId: string;
    /** The base that received it. */
    toBaseId: string;
    /** What both reports say arrived: after tax, whatever the receiver had room for. */
    delivered: Amounts;
    /** When it was there, however late the landing was processed. */
    arrivesAt: Date;
};

/**
 * A leader called a rally off before its launch, or back after it, so that it never arrives.
 * Published by `POST /bases/:id/rallies/:rallyId/recall`, while its bases are locked, and when its
 * launch, or its landing on a base, can't be processed and ends safely (docs/arrivals.md), as
 * everybody walks home then. No event when one that joined it turns back alone, nor for a rally
 * that doesn't launch because its leader isn't in the alliance then: that follows from
 * `alliance.member-left`, `alliance.disbanded` and `alliance.member-joined`.
 */
export type RallyRecalled = {
    rallyId: string;
    target: { spawnId: string } | { baseId: string };
};

/**
 * A job of a base has an end, which it hadn't or which was another one: the job was started, sped
 * up, or ended at once. The last event of a job says when it ends, and nothing tells of the end
 * itself: jobs are lazy, so nobody writes anything then. Published by whatever changes a job
 * (`publishJobsScheduled`): every command of `BaseCommandRunner`, such as `POST /bases/:id/builds`,
 * `/training`, `/heal`, `/research` and `/items/:itemId/use`, and by
 * `POST /bases/:id/alliance/build-help/:requestId/help`, while the base is locked.
 *
 * For the base's own player alone: nobody else may see all of it, such as how many units it trains.
 */
export type JobScheduled = {
    /** The job's own for good, also when it moves. */
    jobId: string;
    /** The base whose job it is, also when another one's help moved it. */
    baseId: string;
    /** Its queue, and what is there when it ends: the level reached, or the units that come. */
    makes:
        | { kind: "build"; buildingId: string; slot: number; level: number }
        | { kind: "training" | "heal"; unitId: string; count: number }
        | { kind: "research"; researchId: string; level: number };
    /** When it ends; the moment of the change for one that ended at once. */
    endsAt: Date;
};

/**
 * An alliance invited a base, or sent it a new invite in place of one that was waiting. Published
 * by `POST /bases/:id/alliance/sent-invites`, while the rows of the alliance and of the invited
 * base are locked.
 */
export type AllianceInviteSent = {
    allianceId: string;
    /** The base that is invited. */
    baseId: string;
    /** The member who sent it. */
    byBaseId: string;
    at: Date;
    /** From then on the invite counts for nothing. No event tells when it expires. */
    expiresAt: Date;
    /** Whether it took the place of one that was waiting, so the base had heard of an invite. */
    renewed: boolean;
};

/**
 * An invite that was waiting is gone without a join. Published by
 * `POST /bases/:id/alliance/invites/decline` and `POST /bases/:id/alliance/sent-invites/revoke`,
 * while the invited base's row is locked. No event for each invite that goes with something else:
 * all those a base has when it joins or founds an alliance (`alliance.member-joined`) or its
 * account is deleted, and all those of an alliance that disbands (`alliance.disbanded`).
 */
export type AllianceInviteEnded = {
    allianceId: string;
    /** The base that was invited. */
    baseId: string;
    reason: "declined" | "revoked";
    at: Date;
};

/**
 * A base asked to join an alliance. Published by `POST /bases/:id/alliance/request`, while the rows
 * of the alliance and of the base are locked. Not when the base asks the same alliance again while
 * its request waits: that changes only when it asked.
 */
export type AllianceRequestSent = {
    allianceId: string;
    /** The base that asks. */
    baseId: string;
    /** The members who may approve it: the leader, and those whose rank has `approveRequests`. */
    approverIds: ReadonlyArray<string>;
};

/**
 * A request that was waiting is gone, without the base joining. Published by
 * `DELETE /bases/:id/alliance/request`, `POST /bases/:id/alliance/reject`,
 * `POST /bases/:id/alliance/request` for the request to another alliance that the new one replaces,
 * and the maintenance pass that carries out the deletion of the base's account, while the base's
 * row is locked; only a rejection locks the alliance's too. No event for one that goes when the
 * base joins or founds an alliance (`alliance.member-joined`), nor for those of an alliance that
 * closes (`alliance.requests-dropped`) or disbands (`alliance.disbanded`).
 */
export type AllianceRequestEnded = {
    allianceId: string;
    /** The base that had asked. */
    baseId: string;
};

/**
 * An alliance closed, and every request to join it is gone. Published by
 * `PATCH /bases/:id/alliance/join-settings`, while the alliance's row is locked. The bases that had
 * asked are not.
 */
export type AllianceRequestsDropped = {
    allianceId: string;
    /** The bases that had asked. */
    requesterIds: ReadonlyArray<string>;
    /** The members who could approve them. */
    approverIds: ReadonlyArray<string>;
};

/**
 * A member who stays may no longer approve requests to join: the leader gave it another rank, or
 * handed over the lead and took a rank without `approveRequests`. Published by
 * `POST /bases/:id/alliance/rank` and `POST /bases/:id/alliance/leader`, while the alliance's row
 * is locked. One that leaves is in `alliance.member-left`.
 */
export type AllianceApproverLost = {
    allianceId: string;
    /** The member. */
    baseId: string;
};

/**
 * A base became a member of an alliance: its founder, or a base that was approved, joined an open
 * one or accepted an invite. Published by `POST /bases/:id/alliance`, and for every other way in by
 * `admitBase`, while the alliance's row is locked and after its membership version rose.
 *
 * `droppedRequestTo` and `droppedInvitesOf` are for the base's own player alone: its new alliance
 * can't see whom else it had asked, or who else had invited it.
 */
export type AllianceMemberJoined = {
    allianceId: string;
    baseId: string;
    /** How it came in. Only by `request` did somebody else let it in, and not it itself. */
    joinedBy: JoinedBy | "founding";
    /** When its stint started. */
    at: Date;
    /** The alliance its request had asked, this one or another, null for none: the request went. */
    droppedRequestTo: string | null;
    /** The alliances whose invites of the base went with its join, also expired ones. */
    droppedInvitesOf: ReadonlyArray<string>;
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
 * row and its last members' bases are still locked, so nobody can post in it or join it meanwhile.
 */
export type AllianceDisbanded = {
    allianceId: string;
    /** When every stint ended. */
    at: Date;
    /** Its last members. */
    memberIds: ReadonlyArray<string>;
    /** Those of them who could approve requests to join it. */
    approverIds: ReadonlyArray<string>;
    /** The bases whose requests to join it went with it. */
    requesterIds: ReadonlyArray<string>;
    /** The bases whose invites went with it, also expired ones. */
    invitedBaseIds: ReadonlyArray<string>;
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

/**
 * An account's deletion was carried out: its bases stay on their maps, without a player. Published
 * by the maintenance pass that carries it out, after `account.sessions-revoked`, while the bases
 * and the account are locked, and the account reads as deleted already.
 */
export type AccountDeleted = {
    accountId: string;
    /** All of its bases, in every world. */
    baseIds: ReadonlyArray<string>;
};
