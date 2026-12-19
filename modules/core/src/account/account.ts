import { MAX_CLOCK_DIFFERENCE_MS } from "../event/event-ranking.js";
import { addMilliseconds, MS_PER_DAY } from "../shared/time.js";

export type Account = {
    id: string;
    createdAt: Date;
    refundCount: number;
    /** The deletion its player or an operator asked for, until it is cancelled; null without. */
    deletion: AccountDeletion | null;
    /**
     * When the deletion was carried out: from then on nothing signs in to the account, and its
     * bases are nobody's to play. Null before.
     */
    deletedAt: Date | null;
};

/** A deletion of an account that waits for its date (see docs/content-pack/accounts.md). */
export type AccountDeletion = {
    requestedAt: Date;
    /** Nothing is deleted before it. */
    deletesAt: Date;
    /** The operator who asked for it (`X-Admin-Actor`), or null when its player did. */
    actor: string | null;
};

/** The days a deletion waits, so the player can change their mind, unless configured. */
export const DEFAULT_ACCOUNT_DELETION_GRACE_DAYS = 14;

/** A deletion asked for at `now`: it waits `graceDays` whole days, 0 for none. */
export function newDeletion(now: Date, graceDays: number, actor: string | null): AccountDeletion {
    return { requestedAt: now, deletesAt: addMilliseconds(now, graceDays * MS_PER_DAY), actor };
}

/**
 * Whether the deletion may be carried out at `now`, by this server's clock: once its date has
 * passed by more than servers' clocks may differ, so a server whose clock runs ahead of the one
 * that set the date still never deletes before it.
 */
export function isDeletionDue(deletion: AccountDeletion, now: Date): boolean {
    return now >= addMilliseconds(deletion.deletesAt, MAX_CLOCK_DIFFERENCE_MS);
}
