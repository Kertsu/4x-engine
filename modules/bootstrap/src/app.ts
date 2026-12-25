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
    DEFAULT_REFRESH_TOKEN_TTL_DAYS,
    DomainEventBus,
    listenForSessionEnds,
    LivePublisher,
    LiveService,
    LiveTickets,
    NotificationDispatcher,
    RefundReadings,
} from "@4x-engine/application";
import {
    applyRetiredTimes,
    clientFloorOf,
    CommonErrors,
    describeDifference,
    isAnalyticsKind,
    MAX_CLOCK_DIFFERENCE_MS,
    type ClockComparison,
    type IdentityProvider,
    MS_PER_DAY,
    PackErrors,
    retiredKeys,
    type ReceiptProvider,
    type NotingUnitOfWork,
} from "@4x-engine/core";
import {
    activatePack,
    connect,
    DEFAULT_DATABASE_LIMITS,
    DEFAULT_POOL_SIZE,
    openActivePackCheck,
    openFirstWorld,
    isTemporaryDatabaseError,
    PgLiveRelay,
    PgUnitOfWork,
    requireRightClock,
    runMigrations,
    type AnalyticsSettings,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import { arrivalLog } from "./arrival/arrival-log.js";
import { startLoop, type LoopPass } from "./background/background-loop.js";
import { oneAtATime, takingTurns } from "./background/one-at-a-time.js";
import { refuseWork } from "./background/refuse-work.js";
import { WorkPause } from "./background/work-pause.js";
import { systemClock } from "./clock/system-clock.js";
import type { AnalyticsConfig, AppConfig } from "./config/app-config.js";
import { loadPack } from "./content/content-pack-loader.js";
import { freezeLog } from "./event/freeze-log.js";
import { HeavyReadLine, heavyReadPlaces } from "./heavy-read/heavy-read-line.js";
import { FakeIdentityProvider } from "./identity/fake-identity-provider.js";
import { GuestIdentityProvider } from "./identity/guest-identity-provider.js";
import { idTokenIdentityProvider, type KeysFetchFailed } from "./identity/id-token-providers.js";
import {
    DEFAULT_LIVE_CONNECTIONS_PER_SESSION,
    DEFAULT_LIVE_PING_INTERVAL_MS,
} from "./live/live-defaults.js";
import { fcmLog } from "./notification/fcm-log.js";
import { FcmNotificationAdapter } from "./notification/fcm-notification-adapter.js";
import { cryptoRandom } from "./random/crypto-random.js";
import { AppStoreReceiptProvider } from "./receipt/app-store-receipt-provider.js";
import { FakeReceiptProvider } from "./receipt/fake-receipt-provider.js";
import { GooglePlayReceiptProvider } from "./receipt/google-play-receipt-provider.js";
import { refundLog } from "./receipt/refund-log.js";
import { Slots } from "./shared/slots.js";
import { drainConnections } from "./shutdown/connection-drain.js";

export { systemClock } from "./clock/system-clock.js";
export { cryptoRandom } from "./random/crypto-random.js";
export type { AppConfig, LiveConfig } from "./config/app-config.js";
export { loadContentPack, loadPack } from "./content/content-pack-loader.js";

/** How soon the answer of a store that was too slow for a pass is used, once it is there. */
const LATE_REFUNDS_POLL_MS = 1000;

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
 * unit of work but to save which pushes it has sent, and stops its background work after the step in
 * progress, for good: it waits to be stopped. Closing the app closes the live sockets and finishes
 * the requests in progress, then stops the background work, then lets the after-commit work of
 * domain events finish, then closes the live relay's connection and the connection pools.
 *
 * With `maxClockDifferenceMs`, that check also compares the server's clock with the database's.
 * While they are further apart, this server does the same with `CLOCK_WRONG`, but goes on once its
 * clock is right. One whose clock is wrong at the start saves nothing by it and never makes its
 * pack the active one.
 *
 * Background work holds at most two connections of the pool at a time, one in each of two lanes: the
 * prompt lane, for the short steps that have to be on time (arrivals, and the claims and saves of
 * push notifications), and one for every other loop. The rest is left for requests, of which those
 * for heavy reads hold only a few (see heavyReadPlaces); the check of the active pack has one of its
 * own.
 *
 * Throws for a key of a store or of FCM that can't be used, before it reaches for the database.
 * Throws `MIGRATION_SKIPPED` when the database missed a migration, the codes of `loadPack` for a
 * broken pack, those of `activatePack` for one that this database refuses, and an error for an
 * unknown kind in `ANALYTICS_DISABLED_KINDS`. Throws `CLOCK_WRONG` when the server's clock is too
 * far from the database's.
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
    const notificationAdapter =
        config.notificationAdapter ??
        (config.fcm &&
            new FcmNotificationAdapter(
                config.fcm,
                clock,
                fcmLog(() => app?.log, clock)
            ));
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
    const clockLimit = config.maxClockDifferenceMs
        ? { clock, maxDifferenceMs: config.maxClockDifferenceMs }
        : undefined;
    let app: FastifyInstance | undefined;
    const poolSize = config.databasePoolSize ?? DEFAULT_POOL_SIZE;
    const { db, close } = connect(config.databaseUrl, {
        poolSize,
        connectionMs: limits.connectionMs,
        // Only the message: the error also carries the whole client.
        onIdleConnectionLost: ({ message }) =>
            app?.log.warn({ reason: message }, "lost an idle database connection"),
    });
    try {
        await runMigrations(db);
        // Before the first thing it saves by its clock.
        if (clockLimit) {
            await requireRightClock(db, clockLimit);
        }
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
    const stopping = new AbortController();
    // For good: when the server stops, and once its pack is outdated.
    const halted = AbortSignal.any([stopping.signal, outdated.signal]);
    // Every loop and maintenance pass, and the live sockets, stop with the others: for good, or
    // while the server's clock is wrong.
    const work = new WorkPause(halted);
    let active = false;
    const refusal = () => {
        if (outdated.signal.aborted) {
            return outdatedError;
        }

        return active ? work.reason : CommonErrors.SERVER_STARTING();
    };
    // A request admitted before the server knew starts no work after it.
    const anyWork = new PgUnitOfWork(db, limits, analytics, pack.content);
    const refusing = (unit: NotingUnitOfWork) => refuseWork(unit, refusal, work.pauseSignal);
    const unitOfWork = refusing(anyWork);
    // The slot of the background's lane (below), which every loop outside the prompt lane shares.
    const laneSlot = new Slots(1);
    // Heavy reads wait in one line for a few places, so they leave connections for other requests.
    // The smallest pool has no place for them besides the two lanes: there they wait for this one.
    const heavyPlaces = heavyReadPlaces(poolSize);
    const heavyLine = new HeavyReadLine(
        heavyPlaces > 0 ? new Slots(heavyPlaces) : laneSlot,
        limits.connectionMs
    );
    const arrivalKinds = [...ARRIVAL_KINDS, ...(config.arrivalKinds ?? [])];
    const dependencies = {
        pack: pack.content,
        packIdentity: { packId, version, hash },
        clock,
        random: config.random ?? cryptoRandom,
        unitOfWork,
        heavyReads: refusing(takingTurns(anyWork, heavyLine.inTurn)),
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
        notificationAdapter,
        notificationSavesOn: anyWork,
        notificationSources: config.notificationSources,
        onNotificationSourceFailure: (error: unknown, type: string) =>
            app?.log.error(
                { err: error, type },
                "a notification source failed; its pushes are lost"
            ),
    };
    const services = createServices(dependencies);
    // The same, for the loops outside the prompt lane (below): together they hold one connection at a
    // time. On the app's unit of work, so the bases they settle write analytics as a request's would.
    // With a bus of their own: the services register their listeners on the bus they get. These
    // loops carry out no player's action, but maintenance ends the sessions of accounts it deletes,
    // whose bases leave their alliances.
    const backgroundEvents = new DomainEventBus((error, type) =>
        app?.log.error({ err: error, type }, "after-commit work failed")
    );
    const lane = refusing(oneAtATime(anyWork, laneSlot));
    const background = createServices({
        ...dependencies,
        unitOfWork: lane,
        heavyReads: lane,
        domainEvents: backgroundEvents,
    });
    const pruneMarginMs = config.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;
    // The prompt lane, for short steps that can't wait behind a maintenance step, which may hold the
    // other lane for minutes. Each of its loops awaits one unit at a time, and the lane runs them in
    // turn, so one waits for at most one unit of each other loop. Its loops refuse work as every
    // other does, but for the save of pushes that were sent.
    const prompt = oneAtATime(anyWork);
    // On the app's bus, which has the listeners and which the shutdown waits for: kinds publish
    // what happened.
    const arrivals = new ArrivalService(
        pack.content,
        clock,
        refusing(prompt),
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

    // Background work in the same lane: the reads of the alliance feed and the check of the live
    // sockets' sessions. One that waits for its turn when the server stops does nothing: its
    // sockets are gone.
    const liveReads = new LiveService(
        clock,
        refuseWork(lane, () =>
            stopping.signal.aborted ? CommonErrors.SERVER_STOPPING() : undefined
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
        stopping: work.signal,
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
                  stopping: work.signal,
              }
            : undefined,
    });
    heavyLine.follow(app);

    const loops: Array<() => Promise<void>> = [];
    const { log } = app;
    // Every loop starts here, once the pack is active, and stops with the others.
    const starts = new Map<string, () => void>();
    const startBackground = (
        name: string,
        intervalMs: number,
        pass: LoopPass,
        signal = work.signal
    ) =>
        starts.set(name, () =>
            loops.push(startLoop(log, { name, intervalMs, stopping: signal }, pass))
        );
    const activePack = openActivePackCheck(db, hash, limits, clockLimit);
    /** Pauses the work once the clock is wrong, and ends that once it is right. */
    const followClock = ({ verdict, aheadMs }: ClockComparison) => {
        if (verdict === "wrong" && !work.reason) {
            log.warn(
                { clockAheadMs: aheadMs },
                `this server's clock is ${describeDifference(aheadMs)}: refusing requests and pausing background work until it is right`
            );
            work.pause(CommonErrors.CLOCK_WRONG());
        } else if (verdict === "right" && work.reason) {
            // Before anything uses them again: what the stores told is dated by this clock.
            dependencies.refundPolls.readings.distrustDates();
            work.resume();
            log.info(
                { clockAheadMs: aheadMs },
                "this server's clock is right again: taking requests and background work"
            );
        }
    };
    if (config.packActiveCheckMs) {
        const checkPackAndClock = async (signal: AbortSignal) => {
            const answer = await untilAborted(activePack.ask(), signal);
            if (!answer.isActive) {
                log.warn("another pack is active: refusing requests and stopping background work");
                outdated.abort(outdatedError);
            } else if (answer.clock) {
                followClock(answer.clock);
            }
        };
        // Goes on while the clock is wrong, or nothing would notice that it is right again.
        startBackground(
            "active pack check",
            config.packActiveCheckMs,
            checkPackAndClock,
            () => halted
        );
    }
    if (config.eventFreezePollMs) {
        const logPass = freezeLog(log);
        startBackground("event freezing", config.eventFreezePollMs, async (signal) =>
            logPass(await background.freezer.freezeDue({ signal }))
        );
    }
    if (receiptProviders.size > 0) {
        // Not switched off with maintenance: an operator's pass leaves slow stores behind too.
        startBackground("late refunds", LATE_REFUNDS_POLL_MS, async (signal) => {
            const used = await background.refunds.useLateAnswers(signal);
            for (const { name, refunded, pending } of used) {
                const pendingBases = pending.map(({ baseId }) => baseId);
                log.info(
                    { provider: name, refundedReceipts: refunded, pendingBases },
                    "used the late answer of a slow store"
                );
            }
        });
    }
    if (config.arrivalsPollMs) {
        const report = arrivalLog(log);
        startBackground("arrivals", config.arrivalsPollMs, async (signal) => {
            await arrivals.processDue({ signal, report });
        });
    }
    // Its claims and saves use the prompt lane; its sends hold no connection.
    const dispatcher = notificationAdapter
        ? new NotificationDispatcher(
              pack.content,
              hash,
              clock,
              refusing(prompt),
              notificationAdapter,
              (config.refreshTokenTtlDays ?? DEFAULT_REFRESH_TOKEN_TTL_DAYS) * MS_PER_DAY,
              { savesOn: prompt }
          )
        : null;
    if (dispatcher && config.notificationPollMs) {
        startBackground("notifications", config.notificationPollMs, async (signal) => {
            const counts = await dispatcher.dispatch(signal);
            if (Object.values(counts).some((count) => count > 0)) {
                log.info({ counts }, "notifications dispatched");
            }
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
            retiredKeys(pack.content),
            clockLimit
        );
        // Before any request or loop: the rules of retired entries read these times.
        applyRetiredTimes(pack.content, retiredTimes);
    } catch (error) {
        await app.close();
        throw error;
    }
    active = true;
    for (const start of starts.values()) {
        start();
    }
    log.info(
        {
            loops: [...starts.keys()],
            notifications: dispatcher ? "on" : "off, as there is no notification adapter",
        },
        "background work"
    );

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
