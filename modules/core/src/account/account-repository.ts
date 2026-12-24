import type { Account, AccountDeletion } from "./account.js";

/** Where a page of accounts by their refunds goes on: after this account, in that order. */
export type RefundCursor = Pick<Account, "refundCount" | "id">;

/** A deletion that waits, as `listDueForDeletion` lists them and pages on after one. */
export type DueDeletion = { id: string; deletesAt: Date };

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
    /**
     * Up to `limit` accounts whose deletion waits and has `deletesAt` at or before `dueBy`,
     * earliest first, then by id, after `after` in that order. Takes no lock.
     */
    listDueForDeletion(options: {
        dueBy: Date;
        after: DueDeletion | null;
        limit: number;
    }): Promise<ReadonlyArray<DueDeletion>>;
    /**
     * Locks the account's row for the deletion that carries it out, until the unit of work ends,
     * and returns it: null when it doesn't exist. Unlike `lockForSessions`, rows that refer to the
     * account, such as a base, wait for it, and it for them.
     */
    lockForDeletion(id: string): Promise<Account | null>;
    /**
     * Keeps the account from being deleted until the unit of work ends, for work on something of
     * the account that must come before its deletion or not happen: a deletion waits for it, and
     * nothing else does. False when the account was deleted, also by a deletion it waited for, or
     * when the date of its deletion has come by `now`. Such an account isn't locked, so however
     * much of this work there is, a deletion that is due gets this lock. Taken after every base.
     */
    holdOffDeletion(id: string, now: Date): Promise<boolean>;
    /** Records that the account's deletion was carried out at `at`. */
    markDeleted(id: string, at: Date): Promise<void>;
    /** Whether the account's deletion was carried out, as committed now. Takes no lock. */
    isDeleted(id: string): Promise<boolean>;
    /** Counts one refund of a purchase the account paid for. */
    recordRefund(id: string): Promise<void>;
    /** Takes back one such count, when the store reversed the refund. */
    withdrawRefund(id: string): Promise<void>;
    /**
     * Up to `limit` accounts with at least `minRefunds` refunds, most refunds first, and of equal
     * counts the highest id first, after `after` in that order.
     */
    listByRefunds(listing: RefundListing): Promise<ReadonlyArray<Account>>;
};
