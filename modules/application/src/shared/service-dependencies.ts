import {
    MAX_CLOCK_DIFFERENCE_MS,
    MS_PER_SECOND,
    type Clock,
    type ContentPack,
    type IdentityProvider,
    type NotificationAdapter,
    type PackIdentity,
    type RandomSource,
    type LiveRelay,
    type ReceiptProvider,
    type NotingUnitOfWork,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ArrivalKind } from "../arrival/arrival-kinds.js";
import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type {
    NotificationSourceFailure,
    NotificationSources,
} from "../notification/notification-listeners.js";
import type { RefundPollOptions } from "../receipt/receipt-refund-service.js";
import type { AuthSettings } from "../session/auth-settings.js";

/** What every service is built from; bootstrap supplies the implementations. */
export type ServiceDependencies = {
    pack: ContentPack;
    /** The version of `pack`, the active one when this server booted. For what records it. */
    packIdentity: PackIdentity;
    clock: Clock;
    /** Where every roll of luck comes from: a cryptographically secure source in production. */
    random: RandomSource;
    unitOfWork: NotingUnitOfWork;
    /**
     * Runs the heavy reads: those whose time grows with a world, such as a ranking that is worked
     * out anew. The server lets only a few at once hold a connection. Default `unitOfWork`.
     */
    heavyReads?: UnitOfWork;
    /** Delivers the domain events of every player's action. Listeners are registered on it. */
    domainEvents: DomainEventBus;
    /** How sessions and their tokens work. */
    auth: AuthSettings;
    /** How long leaderboards can be read after their window is due to freeze; default 30 days. */
    eventHistoryMs?: number;
    /**
     * How long past `endsAt + settleSeconds` an event's rankings wait before they freeze: as long
     * as a request may still score in the window somewhere. The ordinary transaction limit and
     * MAX_CLOCK_DIFFERENCE_MS; default DEFAULT_FREEZE_DELAY_MS.
     */
    freezeDelayMs?: number;
    receiptProviders?: ReadonlyMap<string, ReceiptProvider>;
    /** Who hears how the stores' refunds were read, and how long a pass waits for them. */
    refundPolls?: RefundPollOptions;
    /** Sends pushes. Without one, nothing is written to the outbox and nothing is sent. */
    notificationAdapter?: NotificationAdapter;
    /** See DispatcherOptions.savesOn. */
    notificationSavesOn?: UnitOfWork;
    /** What events ask for pushes; the engine's triggers unless a test gives its own. */
    notificationSources?: NotificationSources;
    /** Reports a notification source that threw; by default nobody hears of it. */
    onNotificationSourceFailure?: NotificationSourceFailure;
    /** The ways players sign in, each under its name, such as "guest". None by default. */
    identityProviders?: ReadonlyMap<string, IdentityProvider>;
    /** Carries live updates to the sockets of every server; none when live updates are off. */
    liveRelay?: LiveRelay;
    /** How requests catch their bases up on overdue arrivals (see catchingUp). */
    arrivals?: ArrivalDependencies;
};

/** What the services process overdue arrivals with. */
export type ArrivalDependencies = {
    /** The kinds this server applies; default ARRIVAL_KINDS. */
    kinds?: ReadonlyArray<ArrivalKind>;
    /**
     * Where the kinds publish their domain events: the server's, with its listeners, also for
     * services with a bus of their own. Default `domainEvents`.
     */
    domainEvents?: DomainEventBus;
    /** See ArrivalSettings.isTemporary. */
    isTemporary?: (error: unknown) => boolean;
};

/** The freeze delay with the default transaction limit of 30 seconds. */
export const DEFAULT_FREEZE_DELAY_MS = 30 * MS_PER_SECOND + MAX_CLOCK_DIFFERENCE_MS;
