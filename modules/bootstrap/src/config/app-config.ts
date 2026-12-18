import type { DomainEventBus } from "@4x-engine/application";
import type { Clock, RandomSource } from "@4x-engine/core";
import type { DatabaseLimits } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import type { GooglePlayConfig } from "../receipt/google-play-receipt-provider.js";

export type AppConfig = {
    databaseUrl: string;
    /** The most connections this server opens; default 10. */
    databasePoolSize?: number;
    /** Each one left out keeps its default (see DEFAULT_DATABASE_LIMITS). */
    databaseLimits?: Partial<DatabaseLimits>;
    contentPackDir: string;
    /**
     * Makes the server reachable, such as `app.listen`. Called before the pack becomes the active
     * one, so a server that can't listen leaves the others serving.
     */
    listen?: (app: FastifyInstance) => Promise<unknown>;
    /** Lets a pack run again that is older than the active one, for development. */
    allowPackDowngrade?: boolean;
    /**
     * If set, the server checks this often that its pack is still the active one, and stops taking
     * requests once it isn't. The environment's default is 5 seconds; unset here, tests may run
     * servers with several packs on one database.
     */
    packActiveCheckMs?: number;
    /** Signs access tokens (AUTH_SECRET). */
    authSecret: string;
    /** How long an access token works; default 900 seconds. */
    accessTokenTtlSeconds?: number;
    /** How long a session lasts after its last refresh; default 60 days. */
    refreshTokenTtlDays?: number;
    /** How many sessions an account may have at once; default 1. */
    maxSessionsPerAccount?: number;
    clock?: Clock;
    /** Where rolls of luck come from; a cryptographically secure source unless a test fixes it. */
    random?: RandomSource;
    /** For tests, with listeners of their own. By default one without listeners. */
    domainEvents?: DomainEventBus;
    logger?: boolean;
    /** Enables `POST /maintenance/prune` with this bearer token. */
    maintenanceToken?: string;
    /** Enables the `/admin/event-windows` routes with this bearer token. */
    adminToken?: string;
    /** Enables the untrusted fake receipt provider for local development and tests. */
    receiptsFake?: boolean;
    /** Enables Google Play verification and void polling for this Android package. */
    googlePlay?: GooglePlayConfig;
    /** If set, the server runs maintenance itself this often. */
    pruneIntervalMs?: number;
    /**
     * If set, the server looks this often for event rankings that are due and freezes them (see
     * EventFreezeService). The environment's default is 5 seconds; unset here, tests drive the
     * freeze through maintenance instead.
     */
    eventFreezePollMs?: number;
    /** Kept this long past the point they are unneeded; default 24 h. */
    pruneMarginMs?: number;
    /** How long leaderboards can be read after their window is due to freeze; default 30 days. */
    eventHistoryMs?: number;
    /** What goes to `analytics_events`; by default every kind. */
    analytics?: AnalyticsConfig;
};

export type AnalyticsConfig = {
    /** False writes no analytics at all; default true. */
    enabled?: boolean;
    /** Kinds never written. A kind the engine doesn't know stops the boot. */
    disabledKinds?: ReadonlyArray<string>;
};
