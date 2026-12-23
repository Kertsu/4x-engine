import {
    buildApi,
    DEFAULT_PRUNE_MARGIN_MS,
    DEFAULT_READS_BUDGET,
    DEFAULT_WRITES_BUDGET,
    type Budget,
} from "@4x-engine/api";
import {
    ARRIVAL_KINDS,
    ARRIVAL_LOCK_WAIT_MS,
    ArrivalService,
    createServices,
    RefundReadings,
    DomainEventBus,
    listenForSessionEnds,
    LivePublisher,
    LiveService,
    LiveTickets,
} from "@4x-engine/application";
import {
    applyRetiredTimes,
    clientFloorOf,
    CommonErrors,
    isAnalyticsKind,
    MAX_CLOCK_DIFFERENCE_MS,
    type IdentityProvider,
    PackErrors,
    retiredKeys,
    type ReceiptProvider,
} from "@4x-engine/core";
import {
    activatePack,
    connect,
    DEFAULT_DATABASE_LIMITS,
    openActivePackCheck,
    openFirstWorld,
    isTemporaryDatabaseError,
    PgLiveRelay,
    PgUnitOfWork,
    runMigrations,
    type AnalyticsSettings,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import { arrivalLog } from "./arrival/arrival-log.js";
import { startLoop, type LoopPass } from "./background/background-loop.js";
import { oneAtATime, queue } from "./background/one-at-a-time.js";
import { refuseWork } from "./background/refuse-work.js";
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
import { AppStoreReceiptProvider } from "./receipt/app-store-receipt-provider.js";
import { FakeReceiptProvider } from "./receipt/fake-receipt-provider.js";
import { GooglePlayReceiptProvider } from "./receipt/google-play-receipt-provider.js";
import { refundLog } from "./receipt/refund-log.js";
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

/** A budget per account from its two settings: none for 0 per second, the default's for unset. */
function budgetOf(
    perSecond: number | undefined,
    burst: number | undefined,
    fallback: Budget
): Budget | null {
    if (perSecond === 0) {
        return null;
    }

    return { perSecond: perSecond ?? fallback.perSecond, burst: burst ?? fallback.burst };
}

/**
 * Composition root: validates the pack, migrates the database, opens its first world if it has
 * none, wires every layer, calls `listen` if given, and only then makes the pack the active one,
 * so a server that can't serve never takes the place of the others. Until then every request but
 * `GET /health` gets `SERVER_STARTING`, and no background work starts.
 *
 * With `packActiveCheckMs`, once another server has made its pack the active one, this one answers
 * every new request but `GET /health` with `PACK_OUTDATED`, closes its live sockets, starts no other
 * unit of work, and stops its background work after the step in progress, for good: it waits to be
 * stopped. Closing the app closes the live sockets and finishes the requests in progress, then
 * stops the background work, then lets the after-commit work of domain events finish, then closes
 * the live relay's connection and the connection pools.
 *
 * Background work holds at most two connections of the pool at a time: one for arrivals, which
 * have to be on time, and one for every other loop. The rest is left for requests; the check of the
 * active pack has one of its own.
 *
 * Throws `MIGRATION_SKIPPED` when the database missed a migration, the codes of `loadPack` for a
 * broken pack, those of `activatePack` for one that this database refuses, and an error for an
 * unknown kind in `ANALYTICS_DISABLED_KINDS`.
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
    if (config.appStore) {
        receiptProviders.set("app-store", new AppStoreReceiptProvider(config.appStore, clock));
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
    } catch (error) {
        await close();
        throw error;
    }

    const domainEvents =
        config.domainEvents ??
        new DomainEventBus((error, type) =>
            app?.log.error({ err: error, type }, "after-commit work failed")
        );

    // Its own connection, outside the pool: a listening connection is never given back.
    const relay =
        config.live &&
        new PgLiveRelay(config.databaseUrl, {
            timeoutMs: limits.queryMs,
            retryMs: config.live.relayRetryMs,
            onProblem: (problem, error) => app?.log.warn({ err: error }, problem),
        });
    await relay?.start();

    const { packId, version, hash } = pack.version;
    const outdated = new AbortController();
    // Aborts `outdated` too, so that a loop that gets it from its work knows it was stopped.
    const outdatedError = PackErrors.PACK_OUTDATED();
    let active = false;
    const refusal = () =>
        outdated.signal.aborted
            ? outdatedError
            : active
              ? undefined
              : CommonErrors.SERVER_STARTING();
    // A request admitted before the server knew starts no work after it.
    const unitOfWork = refuseWork(new PgUnitOfWork(db, limits, analytics), refusal);
    const arrivalKinds = [...ARRIVAL_KINDS, ...(config.arrivalKinds ?? [])];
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
        // One of each for both sets of services: an outage is one line however it is met, and a
        // loop and an operator's pass never ask a store twice at once.
        refundPolls: { ...refundLog(() => app?.log), readings: new RefundReadings() },
        identityProviders,
        // Kinds publish on the app's bus, which has the listeners, also when a background loop
        // catches a base up.
        arrivals: { kinds: arrivalKinds, domainEvents, isTemporary: isTemporaryDatabaseError },
        liveRelay: relay || undefined,
    };
    const services = createServices(dependencies);
    // The same, for the loops but arrivals: together they hold one connection at a time. On the
    // app's unit of work, so the bases they settle write analytics as a request's would.
    // With a bus of their own: the services register their listeners on the bus they get. These
    // loops carry out no player's action, but maintenance ends the sessions of accounts it deletes,
    // whose bases leave their alliances.
    const backgroundEvents = new DomainEventBus((error, type) =>
        app?.log.error({ err: error, type }, "after-commit work failed")
    );
    const inTurn = queue();
    const background = createServices({
        ...dependencies,
        unitOfWork: oneAtATime(unitOfWork, inTurn),
        domainEvents: backgroundEvents,
    });
    const pruneMarginMs = config.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;
    // A lane of their own, as a maintenance step may hold the other one for minutes. On the app's
    // bus, which has the listeners and which the shutdown waits for: kinds publish what happened.
    const arrivals = new ArrivalService(
        pack.content,
        clock,
        oneAtATime(unitOfWork),
        domainEvents,
        arrivalKinds,
        {
            lockWaitMs: Math.min(ARRIVAL_LOCK_WAIT_MS, limits.lockMs),
            isTemporary: isTemporaryDatabaseError,
        }
    );

    if (relay) {
        // On both buses: maintenance ends the sessions of the accounts it deletes.
        for (const bus of [domainEvents, backgroundEvents]) {
            listenForSessionEnds(bus, new LivePublisher(relay));
        }
    }

    const stopping = new AbortController();
    // Every loop and maintenance pass stops with the others: when the server stops, and for good
    // once its pack is outdated.
    const halted = AbortSignal.any([stopping.signal, outdated.signal]);
    // Background work in the same queue: the reads of the alliance feed and the check of the live
    // sockets' sessions. One that waits for its turn when the server stops does nothing: its
    // sockets are gone.
    const liveReads = new LiveService(
        clock,
        oneAtATime(
            refuseWork(unitOfWork, () =>
                stopping.signal.aborted ? CommonErrors.SERVER_STOPPING() : undefined
            ),
            inTurn
        ),
        new LiveTickets(config.authSecret, clock)
    );
    app = buildApi(services, {
        logger: config.logger,
        trustProxy: config.trustProxy,
        clock,
        authRateLimits: {
            requestsPerMinute: config.authRequestsPerMinutePerIp,
            newAccountsPerHour: config.authNewAccountsPerHourPerIp,
        },
        accountRateLimits: {
            writes: budgetOf(
                config.rateLimitWritesPerSecond,
                config.rateLimitWritesBurst,
                DEFAULT_WRITES_BUDGET
            ),
            reads: budgetOf(
                config.rateLimitReadsPerSecond,
                config.rateLimitReadsBurst,
                DEFAULT_READS_BUDGET
            ),
        },
        maintenanceToken: config.maintenanceToken,
        pruneMarginMs,
        adminToken: config.adminToken,
        pack: pack.client,
        clientFloor: clientFloorOf(pack.info),
        stopping: halted,
        refusal,
        live: relay
            ? {
                  relay,
                  reads: liveReads,
                  connectionsPerSession:
                      config.live?.connectionsPerSession ?? DEFAULT_LIVE_CONNECTIONS_PER_SESSION,
                  pingIntervalMs: config.live?.pingIntervalMs ?? DEFAULT_LIVE_PING_INTERVAL_MS,
                  endedSessions: (sessionIds) => liveReads.endedSessions(sessionIds),
                  sessionCheckRetryMs: config.live?.sessionCheckRetryMs,
                  outdated: outdated.signal,
              }
            : undefined,
    });

    const loops: Array<() => Promise<void>> = [];
    const { log } = app;
    // Every loop starts here, once the pack is active, and stops with the others.
    const starts: Array<() => void> = [];
    const startBackground = (name: string, intervalMs: number, pass: LoopPass) =>
        starts.push(() => loops.push(startLoop(log, { name, intervalMs, stopping: halted }, pass)));
    const activePack = openActivePackCheck(db, hash, limits);
    if (config.packActiveCheckMs) {
        startBackground("active pack check", config.packActiveCheckMs, async (signal) => {
            if (!(await untilAborted(activePack.isActive(), signal))) {
                log.warn("another pack is active: refusing requests and stopping background work");
                outdated.abort(outdatedError);
            }
        });
    }
    if (config.eventFreezePollMs) {
        const logPass = freezeLog(log);
        startBackground("event freezing", config.eventFreezePollMs, async (signal) =>
            logPass(await background.freezer.freezeDue({ signal }))
        );
    }
    if (config.arrivalsPollMs) {
        const report = arrivalLog(log);
        startBackground("arrivals", config.arrivalsPollMs, async (signal) => {
            await arrivals.processDue({ signal, report });
        });
    }
    if (config.pruneIntervalMs) {
        startBackground("maintenance", config.pruneIntervalMs, async (signal) => {
            // The refund log has told of the polls that failed, once.
            const { failedRefundPolls: _logged, ...counts } = await background.maintenance.run(
                pruneMarginMs,
                signal
            );
            log.info({ counts }, "maintenance complete");
            if (counts.pendingBases.length > 0) {
                log.warn(
                    { baseIds: counts.pendingBases },
                    "maintenance left bases with an arrival that can't be processed now for its next pass"
                );
            }
        });
    }
    drainConnections(app);
    // Fastify refuses new requests, then runs preClose, waits for the requests in progress, and
    // runs onClose. One onClose hook, because several would run last to first. The live sockets
    // close in a preClose hook of their own (see live-routes.ts): the server waits for them too.
    // Their reads, of sessions and of alliances, end in an onClose hook there, which runs before
    // this one.
    app.addHook("preClose", async () => stopping.abort(CommonErrors.SERVER_STOPPING()));
    app.addHook("onClose", async () => {
        await Promise.all(loops.map((stop) => stop()));
        // It needs no connection from the pool, but may want the time the shutdown gives. Live
        // messages go out on the relay's connection, so that closes after it.
        await Promise.all([domainEvents.idle(), backgroundEvents.idle()]);
        await relay?.close();
        await Promise.all([close(), activePack.close()]);
    });

    try {
        await config.listen?.(app);
        const retiredTimes = await activatePack(
            db,
            pack.version,
            {
                allowDowngrade: config.allowPackDowngrade,
                allowIdRemoval: config.allowPackIdRemoval,
                allowTimeChange: config.allowPackTimeChange,
            },
            retiredKeys(pack.content)
        );
        // Before any request or loop: the rules of retired entries read these times.
        applyRetiredTimes(pack.content, retiredTimes);
    } catch (error) {
        await app.close();
        throw error;
    }
    active = true;
    for (const start of starts) {
        start();
    }

    return app;
}

/**
 * What `promise` gives, unless `signal` is aborted first: then its reason, at once. What `promise`
 * gives later is dropped.
 */
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([promise, aborted]);
    } finally {
        if (onAbort) {
            signal.removeEventListener("abort", onAbort);
        }
    }
}
