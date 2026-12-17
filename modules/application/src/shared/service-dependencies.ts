import type {
    Clock,
    ContentPack,
    PackIdentity,
    RandomSource,
    ReceiptProvider,
    UnitOfWork,
} from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";
import type { AuthSettings } from "../session/auth-settings.js";

/** What every service is built from; bootstrap supplies the implementations. */
export type ServiceDependencies = {
    pack: ContentPack;
    /** The version of `pack`, the active one when this server booted. For what records it. */
    packIdentity: PackIdentity;
    clock: Clock;
    /** Where every roll of luck comes from: a cryptographically secure source in production. */
    random: RandomSource;
    unitOfWork: UnitOfWork;
    /** Delivers the domain events of every player's action. Listeners are registered on it. */
    domainEvents: DomainEventBus;
    /** How sessions and their tokens work. */
    auth: AuthSettings;
    /** How long leaderboards can be read after their window could be finalised; default 30 days. */
    eventHistoryMs?: number;
    receiptProviders?: ReadonlyMap<string, ReceiptProvider>;
};
