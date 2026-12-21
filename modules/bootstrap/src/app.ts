import { buildApi, DEFAULT_PRUNE_MARGIN_MS } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    listenForSessionEnds,
    LivePublisher,
} from "@4x-engine/application";
import {
    CommonErrors,
    isAnalyticsKind,
    MAX_CLOCK_DIFFERENCE_MS,
    type IdentityProvider,
    type ReceiptProvider,
} from "@4x-engine/core";
import {
    activatePack,
    connect,
    DEFAULT_DATABASE_LIMITS,
    openFirstWorld,
    PgLiveRelay,
    PgUnitOfWork,
    runMigrations,
    type AnalyticsSettings,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import { startLoop } from "./background/background-loop.js";
import { oneAtATime } from "./background/one-at-a-time.js";
import { systemClock } from "./clock/system-clock.js";
import type { AnalyticsConfig, AppConfig } from "./config/app-config.js";
import { loadPack } from "./content/content-pack-loader.js";
import { freezeLog } from "./event/freeze-log.js";
import { FakeIdentityProvider } from "./identity/fake-identity-provider.js";
import { GuestIdentityProvider } from "./identity/guest-identity-provider.js";
import { idTokenIdentityProvider, type KeysFetchFailed } from "./identity/id-token-providers.js";
import {
    DEFAULT_LIVE_CONNECTIONS_PER_SESSION,
    DEFAULT_LIVE_PING_INTERVAL_MS,
} from "./live/live-defaults.js";
import { cryptoRandom } from "./random/crypto-random.js";
import { FakeReceiptProvider } from "./receipt/fake-receipt-provider.js";
import { GooglePlayReceiptProvider } from "./receipt/google-play-receipt-provider.js";
import { drainConnections } from "./shutdown/connection-drain.js";

export { systemClock } from "./clock/system-clock.js";
export { cryptoRandom } from "./random/crypto-random.js";
export type { AppConfig, LiveConfig } from "./config/app-config.js";
export { loadContentPack, loadPack } from "./content/content-pack-loader.js";

/**
 * What this server writes to analytics. Throws for a disabled kind the engine doesn't know, so a
 * typo stops the boot instead of leaving a kind on.
 */
function analyticsSettings(
    { enabled = true, disabledKinds = [] }: AnalyticsConfig,
    packVersion: string
): AnalyticsSettings {
    const unknown = disabledKinds.filter((kind) => !isAnalyticsKind(kind));
    if (unknown.length > 0) {
        throw new Error(
            `ANALYTICS_DISABLED_KINDS names kinds the engine doesn't record: ${unknown.join(", ")}`
        );
    }

    return enabled
        ? { enabled, packVersion, disabledKinds: new Set(disabledKinds.filter(isAnalyticsKind)) }
        : { enabled };
}

/**
 * Composition root: validates the pack, migrates the database, opens its first world if it has
 * none, makes the pack its active one and wires every layer.
 *
 * Closing the app closes the live sockets and finishes the requests in progress, then stops the
 * background work, then lets the after-commit work of domain events finish, then closes the live
 * relay's connection and the connection pool. Throws
 * `MIGRATION_SKIPPED` when the database missed a migration, the codes of `loadPack` for a broken
 * pack, those of `activatePack` for one that this database refuses, and an error for an unknown
 * kind in `ANALYTICS_DISABLED_KINDS`.
 */
export async function createApp(
    config: AppConfig,
    fakeReceipts = new FakeReceiptProvider()
): Promise<FastifyInstance> {
    const pack = loadPack(config.contentPackDir);
    const analytics = analyticsSettings(config.analytics ?? {}, pack.version.version);
    const clock = config.clock ?? systemClock;
    const receiptProviders = new Map<string, ReceiptProvider>();
    if (config.receiptsFake) {
        receiptProviders.set("fake", fakeReceipts);
    }
    if (config.googlePlay) {
        receiptProviders.set(
            "google-play",
            new GooglePlayReceiptProvider(config.googlePlay, clock)
        );
    }
    const identityProviders = new Map<string, IdentityProvider>([
        ["guest", new GuestIdentityProvider()],
    ]);
    if (config.identityFake) {
        identityProviders.set("fake", new FakeIdentityProvider());
    }
    // Only the reason, which holds nothing a client sent.
    const onKeysFetchFailed: KeysFetchFailed = (provider, reason) =>
        app?.log.warn({ provider, reason }, "couldn't fetch an identity provider's keys");
    if (config.googleSignIn) {
        identityProviders.set(
            "google",
            idTokenIdentityProvider("google", config.googleSignIn, clock, onKeysFetchFailed)
        );
    }
    if (config.appleSignIn) {
        identityProviders.set(
            "apple",
            idTokenIdentityProvider("apple", config.appleSignIn, clock, onKeysFetchFailed)
        );
    }

    const limits = { ...DEFAULT_DATABASE_LIMITS, ...config.databaseLimits };
    let app: FastifyInstance | undefined;
    const { db, close } = connect(config.databaseUrl, {
        poolSize: config.databasePoolSize,
        connectionMs: limits.connectionMs,
        // Only the message: the error also carries the whole client.
        onIdleConnectionLost: ({ message }) =>
            app?.log.warn({ reason: message }, "lost an idle database connection"),
    });
    try {
        await runMigrations(db);
        await openFirstWorld(db, clock.now());
        await activatePack(db, pack.version, { allowDowngrade: config.allowPackDowngrade });
    } catch (error) {
        await close();
        throw error;
    }

    const domainEvents =
        config.domainEvents ??
        new DomainEventBus((error, type) =>
            app?.log.error({ err: error, type }, "after-commit work failed")
        );

    const { packId, version, hash } = pack.version;
    const unitOfWork = new PgUnitOfWork(db, limits, analytics);
    const dependencies = {
        pack: pack.content,
        packIdentity: { packId, version, hash },
        clock,
        random: config.random ?? cryptoRandom,
        unitOfWork,
        domainEvents,
        auth: {
            secret: config.authSecret,
            accessTokenTtlSeconds: config.accessTokenTtlSeconds,
            refreshTokenTtlDays: config.refreshTokenTtlDays,
            maxSessionsPerAccount: config.maxSessionsPerAccount,
            accountDeletionGraceDays: config.accountDeletionGraceDays,
            devAuth: config.devAuth,
        },
        eventHistoryMs: config.eventHistoryMs,
        // As long as a request may still save points somewhere for a window that has ended.
        freezeDelayMs: limits.transactionMs + MAX_CLOCK_DIFFERENCE_MS,
        receiptProviders,
        identityProviders,
    };
    const services = createServices(dependencies);
    // The same, for the loops: together they hold one connection at a time. On the app's unit
    // of work, so the bases they settle write analytics as a request's would.
    // With a bus of their own: the services register their listeners on the bus they get. The
    // loops carry out no player's action, but maintenance ends the sessions of accounts it deletes.
    const backgroundEvents = new DomainEventBus((error, type) =>
        app?.log.error({ err: error, type }, "after-commit work failed")
    );
    const background = createServices({
        ...dependencies,
        unitOfWork: oneAtATime(unitOfWork),
        domainEvents: backgroundEvents,
    });
    const pruneMarginMs = config.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;

    // Its own connection, outside the pool: a listening connection is never given back.
    const relay =
        config.live &&
        new PgLiveRelay(config.databaseUrl, {
            timeoutMs: limits.queryMs,
            retryMs: config.live.relayRetryMs,
            onProblem: (problem, error) => app?.log.warn({ err: error }, problem),
        });
    await relay?.start();
    if (relay) {
        // On both buses: maintenance ends the sessions of the accounts it deletes.
        for (const bus of [domainEvents, backgroundEvents]) {
            listenForSessionEnds(bus, new LivePublisher(relay));
        }
    }

    const stopping = new AbortController();
    app = buildApi(services, {
        logger: config.logger,
        trustProxy: config.trustProxy,
        clock,
        authRateLimits: {
            requestsPerMinute: config.authRequestsPerMinutePerIp,
            newAccountsPerHour: config.authNewAccountsPerHourPerIp,
        },
        maintenanceToken: config.maintenanceToken,
        pruneMarginMs,
        adminToken: config.adminToken,
        stopping: stopping.signal,
        live: relay
            ? {
                  relay,
                  connectionsPerSession:
                      config.live?.connectionsPerSession ?? DEFAULT_LIVE_CONNECTIONS_PER_SESSION,
                  pingIntervalMs: config.live?.pingIntervalMs ?? DEFAULT_LIVE_PING_INTERVAL_MS,
                  endedSessions: (sessionIds) => background.live.endedSessions(sessionIds),
                  sessionCheckRetryMs: config.live?.sessionCheckRetryMs,
              }
            : undefined,
    });

    const loops: Array<() => Promise<void>> = [];
    if (config.eventFreezePollMs) {
        const schedule = {
            name: "event freezing",
            intervalMs: config.eventFreezePollMs,
            stopping: stopping.signal,
        };
        const logPass = freezeLog(app.log);
        loops.push(
            startLoop(app.log, schedule, async (signal) =>
                logPass(await background.freezer.freezeDue({ signal }))
            )
        );
    }
    if (config.pruneIntervalMs) {
        const { log } = app;
        const schedule = {
            name: "maintenance",
            intervalMs: config.pruneIntervalMs,
            stopping: stopping.signal,
        };
        loops.push(
            startLoop(log, schedule, async (signal) => {
                const counts = await background.maintenance.run(pruneMarginMs, signal);
                log.info({ counts }, "maintenance complete");
            })
        );
    }
    drainConnections(app);
    // Fastify refuses new requests, then runs preClose, waits for the requests in progress, and
    // runs onClose. One onClose hook, because several would run last to first. The live sockets
    // close in a preClose hook of their own (see live-routes.ts): the server waits for them too.
    // A check of their sessions ends in an onClose hook there, which runs before this one.
    app.addHook("preClose", async () => stopping.abort(CommonErrors.SERVER_STOPPING()));
    app.addHook("onClose", async () => {
        await Promise.all(loops.map((stop) => stop()));
        // It needs no connection from the pool, but may want the time the shutdown gives. Live
        // messages go out on the relay's connection, so that closes after it.
        await Promise.all([domainEvents.idle(), backgroundEvents.idle()]);
        await relay?.close();
        await close();
    });

    return app;
}
