import type { Account } from "./account.js";

export type AccountRepository = {
    create(account: Omit<Account, "refundCount">): Promise<void>;
    findById(id: string): Promise<Account | null>;
    /**
     * Locks the account's row until the unit of work ends, so that work on its set of sessions
     * goes one at a time. Returns whether it exists. Rows that refer to it can still be added.
     */
    lockForSessions(id: string): Promise<boolean>;
    /**
     * Takes the same lock as `lockForSessions`, for work on the account's set of identities, so
     * that linking, unlinking and signing in to the account go one at a time. Returns whether it
     * exists.
     */
    lockForIdentities(id: string): Promise<boolean>;
    recordRefund(id: string): Promise<void>;
};
