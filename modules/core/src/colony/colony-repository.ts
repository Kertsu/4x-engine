import type { Tile } from "../map/tile.js";
import type { ColonyProfile, ProfileIdentity } from "../profile/colony-profile.js";
import type { Colony } from "./colony.js";

/** Which arrival rows a march without a result still holds back from pruning. */
export type ArrivalTarget = "spawn" | "node";

export type ColonyPosition = Tile & { id: string };
export type ProfileMoment = { colonyId: string; at: Date };
export type ProfileAtMoment = ProfileMoment & {
    current: ColonyProfile;
    previous: ProfileIdentity | null;
};

export type ColonySaveOptions = {
    /** Windows read in full for retraction; only these may lose saved tier claims. */
    replaceEventClaimsIn?: Array<string>;
};

export type ColonyRepository = {
    /**
     * Fails with COLONY_LIMIT_REACHED if the account already has a colony, and with CONFLICT if
     * another colony took the same tile at the same moment (the caller may retry). Throws
     * NAME_TAKEN when the profile name is already in use in the group.
     */
    insert(colony: Colony): Promise<void>;
    /**
     * Loads `incoming` with the attacks on the colony that have no stored result yet; `update`
     * stores the result of each one a settle has landed.
     */
    findById(id: string): Promise<Colony | null>;
    /** Immutable identity for authorizing work before planning its row locks. */
    findIdentity(id: string): Promise<Pick<Colony, "id" | "accountId"> | null>;
    /** Reads profile state and its owner without loading gameplay state. */
    findProfile(id: string): Promise<Pick<Colony, "id" | "accountId" | "profile"> | null>;
    /** Profile state for a roster, without owners or gameplay state. */
    profilesByIds(ids: Array<string>): Promise<Array<Pick<Colony, "id" | "profile">>>;
    /** Reads the identity in effect for each report time, falling back to current when unchanged. */
    profilesAt(moments: Array<ProfileMoment>): Promise<Array<ProfileAtMoment>>;
    /** Keep the previous identity through this instant; ties retain the first replacement. */
    recordProfileReplacement(colonyId: string, at: Date, previous: ProfileIdentity): Promise<void>;
    /** The colony's group now (null: in none), without loading its state. */
    currentGroupOf(id: string): Promise<string | null>;
    /** The colony's tile without loading its private state. */
    findPosition(id: string): Promise<Tile | null>;
    /** Locks these rows and unresolved scout dependencies in ascending id order, without loading them. */
    lockByIds(ids: ReadonlyArray<string>): Promise<void>;
    /** Locks the row and also loads the requested event windows, even if already delivered. */
    findByIdForUpdate(id: string, includeEventWindows?: Array<string>): Promise<Colony | null>;
    /** Optimistic save; throws NAME_TAKEN for a profile name conflict in the destination group. */
    update(colony: Colony, options?: ColonySaveOptions): Promise<void>;
    /** Every colony's id and tile. */
    positions(): Promise<Array<ColonyPosition>>;
    /**
     * Map anchors, profile state and the tag of each colony's alliance now (null in none or in
     * one without a tag), without loading gameplay state.
     */
    mapColonies(): Promise<
        Array<ColonyPosition & Pick<Colony, "profile"> & { allianceTag: string | null }>
    >;
    /**
     * For each spawn (or node) that saved marches without a result target, the earliest of their
     * arrivals: no arrival row from then on may be pruned, as those marches still replay them.
     */
    pendingSince(target: ArrivalTarget): Promise<Map<string, Date>>;
    /**
     * Colonies whose saved state still waits on something that happened before `before`: a march
     * without a result that arrived then, an attack that landed then with no result, or a
     * reinforcement return, transfer landing or scout landing that hasn't been saved.
     */
    staleIds(before: Date): Promise<Array<string>>;
    /**
     * Colonies with unsaved work that may score in a window ending at `before`: marches or jobs
     * started before then, or outgoing transfers or scouts landing before then.
     */
    unsettledIds(before: Date): Promise<Array<string>>;
    /** Deletes expired quest periods at or before `before` whose colony has saved past the reset. */
    pruneQuestProgress(before: Date): Promise<number>;
};
