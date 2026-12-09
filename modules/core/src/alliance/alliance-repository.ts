import type { Alliance, Membership } from "./alliance.js";

/**
 * Alliances and their membership history. A colony is a member of at most one alliance at a time;
 * every stint is kept with its dates (see Membership) until pruned.
 */
export type AllianceRepository = {
    /** Fails with ALREADY_IN_ALLIANCE if a member is already in another alliance. */
    insert(alliance: Alliance): Promise<void>;
    findById(id: string): Promise<Alliance | null>;
    /** Like findById, but locks the alliance until the surrounding transaction ends. */
    findByIdForUpdate(id: string): Promise<Alliance | null>;
    /** The id of the colony's alliance now, or null. */
    allianceOf(colonyId: string): Promise<string | null>;
    /**
     * Saves the leader and members: a stint ends at `at` for each member no longer listed, and
     * starts at its `joinedAt` for each new one. Same failure as insert.
     */
    update(alliance: Alliance, at: Date): Promise<void>;
    /** Disbands: ends every stint at `at` and deletes the alliance. */
    remove(id: string, at: Date): Promise<void>;
    /** Every stint, past or current, of the given colonies. */
    memberships(colonyIds: string[]): Promise<Membership[]>;
    /** Deletes stints that ended before `before`; returns how many. */
    pruneMemberships(before: Date): Promise<number>;
};
