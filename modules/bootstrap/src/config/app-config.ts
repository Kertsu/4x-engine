import type { Clock } from "@4x-engine/core";

export type AppConfig = {
    databaseUrl: string;
    contentPackDir: string;
    authSecret: string;
    clock?: Clock;
    logger?: boolean;
    /** Enables `POST /maintenance/prune` with this bearer token. */
    maintenanceToken?: string;
    /** If set, the server prunes arrival rows itself this often. */
    pruneIntervalMs?: number;
    /** Kept this long past the point they are unneeded; default 24 h. */
    pruneMarginMs?: number;
};
