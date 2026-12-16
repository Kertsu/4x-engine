import type {
    Authenticator,
    Clock,
    ContentPack,
    PackIdentity,
    ReceiptProvider,
    UnitOfWork,
} from "@4x-engine/core";

/** What every service is built from; bootstrap supplies the implementations. */
export type ServiceDependencies = {
    pack: ContentPack;
    /** The version of `pack`, the active one when this server booted. For what records it. */
    packIdentity: PackIdentity;
    clock: Clock;
    unitOfWork: UnitOfWork;
    authenticator: Authenticator;
    receiptProviders?: ReadonlyMap<string, ReceiptProvider>;
};
