import type { ProfileMoment } from "../base/base-repository.js";
import type { AllianceRewardClaims, AllianceRoleStint } from "./alliance-rewards.js";
import type { Alliance, JoinRequest, Membership } from "./alliance.js";

export type CurrentMembership = { id: string; allianceId: string };

/** Two counts that only rise, each in the transaction of its change, under the alliance's lock. */
type AllianceCounts = {
    /** The membership version: one more with each join (the founder's too), leave or kick. */
    membershipVersion: number;
    /** One more with each rally of the alliance, so a rally that commits later has a higher one. */
    ralliesStarted: number;
};

/** An alliance's members now, and its counts. */
export type AllianceRoster = AllianceCounts & { baseIds: Array<string> };

/** The alliance a base is in now, with that alliance's counts. */
export type CurrentAlliance = AllianceCounts & { baseId: string; allianceId: string };

/** What went with the stint that a founding or a join started: what else the base waited for. */
export type DroppedByJoin = {
    /** The alliance the base had asked to join, null for none. */
    droppedRequestTo: string | null;
    /** The alliances whose invites the base had, also expired ones. */
    droppedInvitesOf: Array<string>;
};

/**
 * Alliances, their membership history and the requests to join them. A base is a member of at
 * most one alliance at a time; every stint is kept with its dates (see Membership) until pruned.
 * Starting a stint, also by founding, deletes the base's request and the invites it has, and
 * disbanding deletes the alliance's requests and invites.
 */
export type AllianceRepository = {
    /**
     * Fails with ALREADY_IN_ALLIANCE if a member is already in another alliance, and with
     * NAME_TAKEN or TAG_TAKEN if an alliance of the same world has the name or tag, ignoring case.
     * Returns what went with the founder's stint.
     */
    insert(alliance: Alliance): Promise<DroppedByJoin>;
    findById(id: string): Promise<Alliance | null>;
    /** Locks the alliance and its open role stints until the surrounding transaction ends. */
    findByIdForUpdate(id: string): Promise<Alliance | null>;
    /** Locks the alliance row, if it exists, without loading members or locking role stints. */
    lockById(id: string): Promise<boolean>;
    /** The id of the base's alliance now, or null. */
    allianceOf(baseId: string): Promise<string | null>;
    /**
     * The tag of each base's alliance at each moment: none outside an alliance (see allianceAt),
     * else the tag in effect then. A change or disband at exactly `at` still shows the earlier
     * tag. Kept tags outlive a disband; membership stints last as long as pruning keeps them.
     */
    tagsAt(moments: Array<ProfileMoment>): Promise<Array<ProfileMoment & { tag: string | null }>>;
    /** The tag of the base's alliance now; null in none or in one without a tag. */
    currentTag(baseId: string): Promise<string | null>;
    /** The tags of these bases' alliances now, by base id, without the bases that have none. */
    currentTags(baseIds: ReadonlyArray<string>): Promise<Map<string, string>>;
    /** The alliance's roster, read in one statement; null when it doesn't exist. */
    rosterOf(allianceId: string): Promise<AllianceRoster | null>;
    /** The alliance of each of the bases that is in one, read in one statement. */
    currentAlliances(baseIds: ReadonlyArray<string>): Promise<Array<CurrentAlliance>>;
    /** Reads the current stint under a shared alliance lock, blocking membership changes. */
    lockCurrentMembership(baseId: string): Promise<CurrentMembership | null>;
    /**
     * Saves the name, tag (keeping the replaced one through `at`), leader, description, join
     * policy, members and their ranks: a stint ends at `at` for each member no longer listed, and
     * starts at its `joinedAt` for each new one; either raises the membership version by one, as
     * the founder's stint of insert does. Every rank and title that changes does so at one moment:
     * `at`, or later when a server whose clock is ahead has dated a holder's join or the last
     * change of one of those seats later. Same failures as insert. Returns what went with the
     * stints it started: one at most, as bases join one by one.
     */
    update(alliance: Alliance, at: Date): Promise<DroppedByJoin>;
    /**
     * Disbands: ends every stint at `at`, and a rank or title that began later when it began, keeps
     * its tag through `at`, and deletes the alliance.
     * Returns the bases that had asked to join it.
     */
    remove(id: string, at: Date): Promise<Array<string>>;
    /**
     * Saves the base's request in place of any it had; returns the alliance that one asked, null
     * for none. The caller holds the base's lock.
     */
    saveRequest(request: JoinRequest): Promise<string | null>;
    findRequest(baseId: string): Promise<JoinRequest | null>;
    /** Requests to join the alliance, oldest first. */
    requestsTo(allianceId: string): Promise<Array<JoinRequest>>;
    /** Deletes the base's request; returns the alliance it asked, null when it had none. */
    deleteRequest(baseId: string): Promise<string | null>;
    /** Deletes every request to join the alliance; returns the bases that had asked. */
    deleteRequestsTo(allianceId: string): Promise<Array<string>>;
    /** The bases in each of `allianceIds` at `at` (see allianceAt), from the stints kept. */
    membersAt(
        allianceIds: Array<string>,
        at: Date
    ): Promise<Array<{ baseId: string; allianceId: string }>>;
    /** Every stint, past or current, of the given bases. */
    memberships(baseIds: Array<string>): Promise<Array<Membership>>;
    /**
     * Deletes stints that ended before `before` and whose base has settled since they ended;
     * returns how many.
     */
    pruneMemberships(before: Date): Promise<number>;
    /** Open role stints and those that ended after `cutoff`; optionally locks them for a claim. */
    roleStints(baseId: string, cutoff: Date, forClaim?: true): Promise<Array<AllianceRoleStint>>;
    /** Saves claim progress on a locked stint in the same transaction as the payout. */
    saveRewardClaims(stintId: string, claims: AllianceRewardClaims): Promise<void>;
    /** Deletes role stints that ended by `cutoff`; returns how many. */
    pruneRoleStints(cutoff: Date): Promise<number>;
};
