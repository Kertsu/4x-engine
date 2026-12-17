import type { Account, AccountDeletion } from "./account.js";

/** Where a page of accounts by their refunds goes on: after this account, in that order. */
export type RefundCursor = Pick<Account, "refundCount" | "id">;

/** Which accounts `listByRefunds` lists. */
export type RefundListing = {
    /** At least 1: accounts without a refund are never listed. */
    minRefunds: number;
    after: RefundCursor | null;
    limit: number;
};

export type AccountRepository = {
    create(account: Pick<Account, "id" | "createdAt">): Promise<void>;
    findById(id: string): Promise<Account | null>;
    /**
     * Locks the account's row until the unit of work ends, so that work on its set of sessions
     * goes one at a time, and returns the account as it is then: null when it doesn't exist.
     * Rows that refer to it can still be added.
     */
    lockForSessions(id: string): Promise<Account | null>;
    /**
     * Takes the same lock as `lockForSessions`, for work on the account's set of identities, so
     * that linking, unlinking and signing in to the account go one at a time.
     */
    lockForIdentities(id: string): Promise<Account | null>;
    /** Saves the deletion asked for, in place of none, on an account locked for its sessions. */
    scheduleDeletion(id: string, deletion: AccountDeletion): Promise<void>;
    /** Takes back the account's deletion, if it has one that wasn't carried out. */
    cancelDeletion(id: string): Promise<void>;
    recordRefund(id: string): Promise<void>;
    /**
     * Up to `limit` accounts with at least `minRefunds` refunds, most refunds first, and of equal
     * counts the highest id first, after `after` in that order.
     */
    listByRefunds(listing: RefundListing): Promise<ReadonlyArray<Account>>;
};
