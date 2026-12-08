import type { Colony } from "./colony.js";
import type { SpawnArrival, Tile } from "./map.js";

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
    findById(id: string): Promise<Colony | null>;
    /** Like findById, but locks the row until the surrounding transaction ends. */
    findByIdForUpdate(id: string): Promise<Colony | null>;
    /** Optimistic save: succeeds only if the stored version equals colony.version, then bumps it. */
    update(colony: Colony): Promise<void>;
    /** Every colony's tile. */
    positions(): Promise<Tile[]>;
};

/**
 * Arrivals at spawns, shared by every colony. Written once when a march is sent, never updated,
 * and removed only when the march is recalled before it arrives.
 */
export type SpawnRepository = {
    addArrival(arrival: SpawnArrival): Promise<void>;
    removeArrival(marchId: string): Promise<void>;
    /** Arrivals at or before `upTo`, at the given spawns, or at every spawn if omitted. */
    arrivals(upTo: Date, spawnIds?: string[]): Promise<SpawnArrival[]>;
};

export type Repositories = {
    accounts: AccountRepository;
    colonies: ColonyRepository;
    spawns: SpawnRepository;
};

/**
 * Runs a use case's reads and writes in one database transaction: all of its writes commit
 * together or none do. Repositories are only reachable through it, so no write can bypass it.
 */
export type UnitOfWork = {
    run<T>(work: (repos: Repositories) => Promise<T>): Promise<T>;
};

/** Turns credentials into an account id. The dev implementation can be swapped for real auth. */
export type Authenticator = {
    issueToken(accountId: string): Promise<string>;
    /** Returns the account id, or null if the token is not valid. */
    verify(token: string): Promise<string | null>;
};
