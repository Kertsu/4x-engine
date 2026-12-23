import type { AllianceInvite, AllianceInviteCursor } from "./alliance-invite.js";

/** A page of the invites that still count at `now`. */
export type AllianceInviteQuery = { now: Date; limit: number; after?: AllianceInviteCursor };

/**
 * Invites to join alliances, one per alliance and base. A change needs the lock of the base that
 * is invited, and a new invite the alliance's before it. AllianceRepository deletes those of a base
 * that joins or founds an alliance, and those of an alliance that disbands.
 */
export type AllianceInviteRepository = {
    /** The alliance's invites, newest first. */
    listOfAlliance(allianceId: string, query: AllianceInviteQuery): Promise<Array<AllianceInvite>>;
    /** The invites the base has, newest first. */
    listOfBase(baseId: string, query: AllianceInviteQuery): Promise<Array<AllianceInvite>>;
    /** The alliance's invite of the base, also one that has expired. */
    find(allianceId: string, baseId: string): Promise<AllianceInvite | null>;
    /** How many bases other than `exceptBaseId` the alliance's invites at `now` are for. */
    countOthers(allianceId: string, exceptBaseId: string, now: Date): Promise<number>;
    /** Every base the alliance has a row for, also of an invite that has expired. */
    invitedBaseIds(allianceId: string): Promise<Array<string>>;
    /** Saves the invite, replacing the alliance's earlier one of that base. */
    save(invite: AllianceInvite): Promise<void>;
    delete(allianceId: string, baseId: string): Promise<void>;
    /** Deletes every invite these bases have. */
    deleteOfBases(baseIds: ReadonlyArray<string>): Promise<void>;
    /**
     * Deletes up to `limit` invites that expired before `before`; returns how many. Takes no lock
     * on their bases, and passes over an invite that an action is changing.
     */
    prune(before: Date, limit: number): Promise<number>;
};
