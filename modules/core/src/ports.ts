import type { Alliance, Membership } from "./alliance.js";
import type { Colony, IncomingAttack } from "./colony.js";
import type { NodeArrival } from "./gather.js";
import type { MarchResult, SpawnArrival, Tile } from "./map.js";

export type Clock = {
    now(): Date;
};

export type Account = {
    id: string;
    name: string;
    createdAt: Date;
};

export type AccountRepository = {
    create(account: Account): Promise<void>;
    findById(id: string): Promise<Account | null>;
};

export type ColonyRepository = {
    /**
     * Fails with COLONY_LIMIT_REACHED if the account already has a colony, and with CONFLICT if
     * another colony took the same tile at the same moment (the caller may retry).
     */
    insert(colony: Colony): Promise<void>;
    /**
     * Loads `incoming` with the attacks on the colony that have no stored result yet; `update`
     * stores the result of each one a settle has landed.
     */
    findById(id: string): Promise<Colony | null>;
    /** Like findById, but locks the row until the surrounding transaction ends. */
    findByIdForUpdate(id: string): Promise<Colony | null>;
    /** Optimistic save: succeeds only if the stored version equals colony.version, then bumps it. */
    update(colony: Colony): Promise<void>;
    /** Every colony's id and tile. */
    positions(): Promise<(Tile & { id: string })[]>;
    /**
     * For each spawn (or node) that saved marches without a result target, the earliest of their
     * arrivals: no arrival row from then on may be pruned, as those marches still replay them.
     */
    pendingSince(target: "spawn" | "node"): Promise<Map<string, Date>>;
    /**
     * Colonies whose saved state still waits on something that happened before `before`: a march
     * without a result that arrived then, or an attack on it that landed then with no result.
     */
    staleIds(before: Date): Promise<string[]>;
};

/**
 * Arrivals at spawns, shared by every colony. Written once when a march is sent, never updated,
 * and removed when the march is recalled before it arrives, or by pruning (see PruneArrivals).
 */
export type SpawnRepository = {
    addArrival(arrival: SpawnArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    /** Deletes the spawn's arrivals before `before`; returns how many. */
    removeBefore(spawnId: string, before: Date): Promise<number>;
    /** Arrivals at or before `upTo`, at the given spawns, or at every spawn if omitted. */
    arrivals(upTo: Date, spawnIds?: string[]): Promise<SpawnArrival[]>;
};

/**
 * Arrivals at resource nodes, shared by every colony. Written once when a march is sent; the only
 * change is `recalledAt`, set when the march is recalled while it gathers. Removed when the
 * march is recalled before it arrives, or by pruning (see PruneArrivals).
 */
export type NodeRepository = {
    addArrival(arrival: NodeArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    recall(marchId: string, at: Date): Promise<void>;
    /** Deletes the node's arrivals before `before`; returns how many. */
    removeBefore(nodeId: string, before: Date): Promise<number>;
    /** Arrivals at or before `upTo`, at the given nodes, or at every node if omitted. */
    arrivals(upTo: Date, nodeIds?: string[]): Promise<NodeArrival[]>;
    /** The earliest arrival of any node, or null if there are none. */
    earliest(): Promise<Date | null>;
};

/**
 * Attacks on colonies, written once when a march is sent. The result is filled in once, by the
 * defender's first save past the landing, and the row is removed by a recall before arrival or
 * by pruning.
 */
export type AttackRepository = {
    add(defenderColonyId: string, attack: IncomingAttack): Promise<void>;
    remove(marchId: string): Promise<void>;
    /**
     * Deletes attacks that landed before `before` whose result the defender has stored and whose
     * march the attacker has saved with a result (or no longer keeps); returns how many.
     */
    prune(before: Date): Promise<number>;
    result(marchId: string): Promise<MarchResult | null>;
    /** The earliest arrival of an attack with no stored result, or null if there is none. */
    earliestPending(): Promise<Date | null>;
};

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

export type Repositories = {
    accounts: AccountRepository;
    colonies: ColonyRepository;
    spawns: SpawnRepository;
    nodes: NodeRepository;
    attacks: AttackRepository;
    alliances: AllianceRepository;
};

/**
 * Runs a use case's reads and writes in one database transaction: all of its writes commit
 * together or none do. Repositories are only reachable through it, so no write can bypass it.
 */
export type UnitOfWork = {
    run<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
    /**
     * Like run, but no other unit of work overlaps it: it waits for those in progress, and new
     * ones wait for it. For housekeeping that deletes rows a running read might still be about to
     * use (see PruneArrivals); keep it short.
     */
    runAlone<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
};

/** Turns credentials into an account id. The dev implementation can be swapped for real auth. */
export type Authenticator = {
    issueToken(accountId: string): Promise<string>;
    /** Returns the account id, or null if the token is not valid. */
    verify(token: string): Promise<string | null>;
};
