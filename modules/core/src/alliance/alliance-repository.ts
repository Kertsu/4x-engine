import type { ProfileMoment } from "../colony/colony-repository.js";
import type { AllianceRewardClaims, AllianceRoleStint } from "./alliance-rewards.js";
import type { Alliance, JoinRequest, Membership } from "./alliance.js";

export type CurrentMembership = { id: string; allianceId: string };

/**
 * Alliances, their membership history and the requests to join them. A colony is a member of at
 * most one alliance at a time; every stint is kept with its dates (see Membership) until pruned.
 * Starting a stint deletes the colony's request, and disbanding deletes the alliance's.
 */
export type AllianceRepository = {
    /**
     * Fails with ALREADY_IN_ALLIANCE if a member is already in another alliance, and with
     * NAME_TAKEN or TAG_TAKEN if an alliance of the same group has the name or tag, ignoring case.
     */
    insert(alliance: Alliance): Promise<void>;
    findById(id: string): Promise<Alliance | null>;
    /** Locks the alliance and its open role stints until the surrounding transaction ends. */
    findByIdForUpdate(id: string): Promise<Alliance | null>;
    /** Locks the alliance row, if it exists, without loading members or locking role stints. */
    lockById(id: string): Promise<boolean>;
    /** The id of the colony's alliance now, or null. */
    allianceOf(colonyId: string): Promise<string | null>;
    /**
     * The tag of each colony's alliance at each moment: none outside an alliance (see allianceAt),
     * else the tag in effect then. A change or disband at exactly `at` still shows the earlier
     * tag. Kept tags outlive a disband; membership stints last as long as pruning keeps them.
     */
    tagsAt(moments: Array<ProfileMoment>): Promise<Array<ProfileMoment & { tag: string | null }>>;
    /** The tag of the colony's alliance now; null in none or in one without a tag. */
    currentTag(colonyId: string): Promise<string | null>;
    /** Reads the current stint under a shared alliance lock, blocking membership changes. */
    lockCurrentMembership(colonyId: string): Promise<CurrentMembership | null>;
    /**
     * Saves the name, tag (keeping the replaced one through `at`), leader, description, members and their ranks: a stint ends at `at` for each member no longer listed, and
     * starts at its `joinedAt` for each new one. Same failures as insert.
     */
    update(alliance: Alliance, at: Date): Promise<void>;
    /** Disbands: ends every stint at `at`, keeps its tag through `at`, and deletes the alliance. */
    remove(id: string, at: Date): Promise<void>;
    /** Saves the colony's request, replacing any it had. */
    saveRequest(request: JoinRequest): Promise<void>;
    findRequest(colonyId: string): Promise<JoinRequest | null>;
    /** Requests to join the alliance, oldest first. */
    requestsTo(allianceId: string): Promise<Array<JoinRequest>>;
    /** Deletes the colony's request; returns whether it had one. */
    deleteRequest(colonyId: string): Promise<boolean>;
    /** The colonies in each of `allianceIds` at `at` (see allianceAt), from the stints kept. */
    membersAt(
        allianceIds: Array<string>,
        at: Date
    ): Promise<Array<{ colonyId: string; allianceId: string }>>;
    /** Every stint, past or current, of the given colonies. */
    memberships(colonyIds: Array<string>): Promise<Array<Membership>>;
    /**
     * Deletes stints that ended before `before` and whose colony has settled since they ended;
     * returns how many.
     */
    pruneMemberships(before: Date): Promise<number>;
    /** Open role stints and those that ended after `cutoff`; optionally locks them for a claim. */
    roleStints(colonyId: string, cutoff: Date, forClaim?: true): Promise<Array<AllianceRoleStint>>;
    /** Saves claim progress on a locked stint in the same transaction as the payout. */
    saveRewardClaims(stintId: string, claims: AllianceRewardClaims): Promise<void>;
    /** Deletes role stints that ended by `cutoff`; returns how many. */
    pruneRoleStints(cutoff: Date): Promise<number>;
};
