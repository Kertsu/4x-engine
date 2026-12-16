/** Advisory lock keys. They share one database-wide space, so every key is listed here. */

/** Every unit of work holds it shared, `runAlone` and `tryAlone` hold it exclusively. */
export const WORK_LOCK = 4_000_000_001;

/** Held while migrating, so servers starting together take turns. */
export const MIGRATION_LOCK = 4_000_000_002;

/** Held while a booting server checks its content pack and makes it the active one. */
export const PACK_LOCK = 4_000_000_003;
