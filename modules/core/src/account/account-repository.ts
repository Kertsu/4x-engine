import type { Account } from "./account.js";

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
    /**
     * Up to `limit` accounts with at least `minRefunds` refunds, most refunds first, and of equal
     * counts the highest id first, after `after` in that order.
     */
    listByRefunds(listing: RefundListing): Promise<ReadonlyArray<Account>>;
};
