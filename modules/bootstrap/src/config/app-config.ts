import type { DomainEventBus } from "@4x-engine/application";
import type { Clock, RandomSource } from "@4x-engine/core";
import type { DatabaseLimits } from "@4x-engine/persistence";
import type { FastifyBaseLogger } from "fastify";

import type { GooglePlayConfig } from "../receipt/google-play-receipt-provider.js";

export type AppConfig = {
    databaseUrl: string;
    /** The most connections this server opens; default 10. */
    databasePoolSize?: number;
    /** Each one left out keeps its default (see DEFAULT_DATABASE_LIMITS). */
    databaseLimits?: Partial<DatabaseLimits>;
    contentPackDir: string;
    /** Lets a pack run again that is older than the active one, for development. */
    allowPackDowngrade?: boolean;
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
    /** Where the server logs (see serverLogger); without it nothing is logged. */
    logger?: FastifyBaseLogger;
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
    /**
     * Enables the live socket. Without it there is no `/live` route and no relay connection. The
     * environment sets it unless `LIVE_ENABLED=false`.
     */
    live?: LiveConfig;
};

export type LiveConfig = {
    /** Live sockets one session may hold on one server; default 2. */
    connectionsPerSession?: number;
    /** How often every socket is pinged; default 30 seconds. */
    pingIntervalMs?: number;
    /** How long the relay first waits to connect again when its connection is lost; default 0.5 s. */
    relayRetryMs?: number;
};

export type AnalyticsConfig = {
    /** False writes no analytics at all; default true. */
    enabled?: boolean;
    /** Kinds never written. A kind the engine doesn't know stops the boot. */
    disabledKinds?: ReadonlyArray<string>;
};
