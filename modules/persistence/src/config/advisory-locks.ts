/** Advisory lock keys. They share one database-wide space, so every key is listed here. */

/** Every unit of work holds it shared; `runAlone`, `tryAlone` and new migrations exclusively. */
export const WORK_LOCK = 4_000_000_001;

/** Held while migrating, so servers starting together take turns. */
export const MIGRATION_LOCK = 4_000_000_002;

/** Held while a booting server checks its content pack and makes it the active one. */
export const PACK_LOCK = 4_000_000_003;

/** Held while a booting server opens the first world of a new database. */
export const WORLD_LOCK = 4_000_000_004;

/**
 * The class of a window's lock: `pg_advisory_xact_lock(EVENT_WINDOW_LOCK_CLASS, hashtext(windowId))`.
 * Postgres keeps keys of two numbers apart from those of one, above. Two windows whose ids share a
 * hash share a lock, which only makes one wait for the other.
 */
export const EVENT_WINDOW_LOCK_CLASS = 1;

/**
 * The class of a name's lock: `pg_advisory_xact_lock(BASE_NAME_LOCK_CLASS, hashtext(key))`, with
 * the home world and the name as the name index compares it in `key`. Names whose keys share a
 * hash share a lock, which only makes one wait for the other.
 */
export const BASE_NAME_LOCK_CLASS = 2;

/**
 * The class of a map point's lock, taken for its arrivals (see ArrivalRepository.lockPoints):
 * `pg_advisory_xact_lock(ARRIVAL_POINT_LOCK_CLASS, hashtext(worldId || '/' || pointId))`. Those who
 * add one share it (see ArrivalRepository.sharePoint).
 */
export const ARRIVAL_POINT_LOCK_CLASS = 3;

/**
 * The class of a block's lock: `pg_advisory_xact_lock(BASE_BLOCK_LOCK_CLASS, hashtext(key))`, with
 * the map's world and the block's anchor in `key`. A founding holds it from choosing its block to
 * its commit, so others choose another. Blocks whose keys share a hash share a lock, which only
 * makes a founding pass over a free block or wait for another founding.
 */
export const BASE_BLOCK_LOCK_CLASS = 4;

/**
 * The class of an action key's lock: `pg_advisory_xact_lock(ACTION_KEY_LOCK_CLASS, hashtext(key))`,
 * with the account and the action's key in `key`. An action holds it from saving its key to its
 * end, so a copy sees at once that the first is still running. Keys that share a hash share a
 * lock, which only makes one action wait for the other.
 */
export const ACTION_KEY_LOCK_CLASS = 5;
