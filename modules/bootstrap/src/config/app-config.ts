import type { TrustProxy } from "@4x-engine/api";
import type { ArrivalKind, DomainEventBus, NotificationSources } from "@4x-engine/application";
import type { Clock, NotificationAdapter, RandomSource } from "@4x-engine/core";
import type { DatabaseLimits } from "@4x-engine/persistence";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";

import type { IdTokenConfig } from "../identity/id-token-providers.js";
import type { FcmConfig } from "../notification/fcm-notification-adapter.js";
import type { AppStoreConfig } from "../receipt/app-store-receipt-provider.js";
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
    /** Lets a pack leave out ids that earlier packs had, for development. */
    allowPackIdRemoval?: boolean;
    /** Lets a pack start the game's days and weeks at another time, for development. */
    allowPackTimeChange?: boolean;
    /**
     * If set, the server checks this often that its pack is still the active one, and stops taking
     * requests once it isn't. The environment's default is 5 seconds; unset here, tests may run
     * servers with several packs on one database.
     */
    packActiveCheckMs?: number;
    /**
     * If set, the server doesn't start when its clock is further than this from the database's, and
     * each check of its pack (`packActiveCheckMs`) compares them again: it takes no requests and
     * does no background work while they are further apart. The environment's default is 2.5
     * seconds; unset here, tests may run servers with clocks of their own.
     */
    maxClockDifferenceMs?: number;
    /**
     * Lets `POST /accounts` create an account without signing in, for development and tests
     * (DEV_AUTH). Off by default.
     */
    devAuth?: boolean;
    /**
     * Enables the `fake` identity provider, which believes whoever a credential names, for
     * development and tests (IDENTITY_FAKE). Off by default.
     */
    identityFake?: boolean;
    /** Enables the `google` identity provider for these client ids (GOOGLE_CLIENT_IDS). */
    googleSignIn?: IdTokenConfig;
    /** Enables the `apple` identity provider for these client ids (APPLE_CLIENT_IDS). */
    appleSignIn?: IdTokenConfig;
    /** Signs access tokens and live tickets (AUTH_SECRET). */
    authSecret: string;
    /** How long an access token works; default 900 seconds. */
    accessTokenTtlSeconds?: number;
    /** How long a session lasts after its last refresh; default 60 days. */
    refreshTokenTtlDays?: number;
    /** How many sessions an account may have at once; default 1. */
    maxSessionsPerAccount?: number;
    /** ACCOUNT_DELETION_GRACE_DAYS: whole days a deletion waits; default 14, 0 for none. */
    accountDeletionGraceDays?: number;
    /**
     * Requests to `/auth/*` and `POST /accounts` an address may send per minute
     * (AUTH_REQUESTS_PER_MINUTE_PER_IP); default 30, 0 for no limit.
     */
    authRequestsPerMinutePerIp?: number;
    /**
     * Accounts an address may create per hour (AUTH_NEW_ACCOUNTS_PER_HOUR_PER_IP); default 20, 0
     * for no limit.
     */
    authNewAccountsPerHourPerIp?: number;
    /**
     * Writes (every method but GET and HEAD) an account may send per second on the game's routes
     * (RATE_LIMIT_WRITES_PER_SECOND); default 10, 0 for no limit on writes.
     */
    rateLimitWritesPerSecond?: number;
    /** Writes an account may send at once (RATE_LIMIT_WRITES_BURST); default 20. */
    rateLimitWritesBurst?: number;
    /**
     * Reads (GET and HEAD) an account may send per second on the game's routes
     * (RATE_LIMIT_READS_PER_SECOND); default 20, 0 for no limit on reads.
     */
    rateLimitReadsPerSecond?: number;
    /** Reads an account may send at once (RATE_LIMIT_READS_BURST); default 41. */
    rateLimitReadsBurst?: number;
    /** Which proxies tell whom a request came from (TRUST_PROXY); by default none. */
    trustProxy?: TrustProxy;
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
    /** Enables App Store verification for this app, and with `api` asking Apple for its refunds. */
    appStore?: AppStoreConfig;
    /** Sends pushes through FCM. Without it the server writes no push and sends none. */
    fcm?: FcmConfig;
    /** For tests: sends pushes in place of FCM. */
    notificationAdapter?: NotificationAdapter;
    /**
     * If set, and with `fcm` or an adapter, the server sends the pushes that are due this often. The
     * environment's default is 2 seconds; unset here, tests send through maintenance instead.
     */
    notificationPollMs?: number;
    /** For tests: what events ask for pushes, in place of the engine's triggers. */
    notificationSources?: NotificationSources;
    /** If set, the server runs maintenance itself this often. */
    pruneIntervalMs?: number;
    /**
     * If set, the server looks this often for event rankings that are due and freezes them (see
     * EventFreezeService). The environment's default is 5 seconds; unset here, tests drive the
     * freeze through maintenance instead.
     */
    eventFreezePollMs?: number;
    /**
     * If set, the server looks this often for due arrivals and processes them (see ArrivalService).
     * The environment's default is 1 second; unset here, so a test runs it only when it asks to.
     */
    arrivalsPollMs?: number;
    /** For tests: kinds of arrivals the server applies besides ARRIVAL_KINDS. */
    arrivalKinds?: ReadonlyArray<ArrivalKind>;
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
    /**
     * How long a server first waits to check its sockets' sessions again when the check after
     * missed messages failed; default 1 s, then twice as long each time, up to 30 s.
     */
    sessionCheckRetryMs?: number;
};

export type AnalyticsConfig = {
    /** False writes no analytics at all; default true. */
    enabled?: boolean;
    /** Kinds never written. A kind the engine doesn't know stops the boot. */
    disabledKinds?: ReadonlyArray<string>;
};
