import type { Identity } from "./identity.js";

/**
 * The identities of accounts. A provider's subject belongs to one account at most, and an account
 * has one identity of each provider at most. Linking and unlinking hold the account's lock
 * (`AccountRepository.lockForIdentities`).
 */
export type IdentityRepository = {
    /** The account the provider's subject belongs to, or null. Takes no lock. */
    findAccountId(provider: string, subject: string): Promise<string | null>;
    /**
     * Adds the identity, and returns whether it did: false when the subject belongs to an account
     * already. When another unit of work is adding the same subject, it waits for that one to end
     * first. Never fails for that, so the transaction goes on.
     */
    add(identity: Identity): Promise<boolean>;
    /** The account's identities, oldest first. */
    listByAccount(accountId: string): Promise<ReadonlyArray<Identity>>;
    /** Removes every identity of the account, and returns how many. */
    removeAll(accountId: string): Promise<number>;
    /** Removes the account's identity of the provider, and returns whether it had one. */
    remove(accountId: string, provider: string): Promise<boolean>;
};
