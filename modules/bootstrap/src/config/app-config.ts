import type { Clock } from "@4x-engine/core";

import type { GooglePlayConfig } from "../receipt/google-play-receipt-provider.js";

export type AppConfig = {
    databaseUrl: string;
    contentPackDir: string;
    authSecret: string;
    clock?: Clock;
    logger?: boolean;
    /** Enables `POST /maintenance/prune` with this bearer token. */
    maintenanceToken?: string;
    /** Enables the `/admin/event-windows` routes with this bearer token. */
    adminToken?: string;
    /** Enables the untrusted fake receipt provider for local development and tests. */
    receiptsFake?: boolean;
    /** Enables Google Play verification and void polling for this Android package. */
    googlePlay?: GooglePlayConfig;
    /** If set, the server prunes arrival rows itself this often. */
    pruneIntervalMs?: number;
    /** Kept this long past the point they are unneeded; default 24 h. */
    pruneMarginMs?: number;
};
