import type {
    Authenticator,
    Clock,
    ContentPack,
    ReceiptProvider,
    UnitOfWork,
} from "@4x-engine/core";

/** What every service is built from; bootstrap supplies the implementations. */
export type ServiceDependencies = {
    pack: ContentPack;
    clock: Clock;
    unitOfWork: UnitOfWork;
    authenticator: Authenticator;
    receiptProviders?: ReadonlyMap<string, ReceiptProvider>;
};
