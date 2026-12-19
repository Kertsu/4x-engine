import type { RateLimited } from "@4x-engine/core";

/** A place for one new account, held while the work that took it runs. */
export type NewAccountPlace = {
    /** Gives the place back, for work that created no account after all. Twice does nothing. */
    release(): void;
};

/**
 * The new accounts a request may still create, such as those its address has left this hour.
 * Kept in memory by the API, so taking a place and giving it back touch no database.
 */
export type NewAccountLimit = {
    /** Takes a place for one new account, or returns null when none is left. */
    take(): NewAccountPlace | null;
    /** The error that refuses a new account now, with when a place may be free again. */
    refusal(): RateLimited;
};

/**
 * Runs `work`, which creates an account, with a place taken from `limit`: kept when it returns,
 * given back when it throws. Throws the limit's refusal, before `work` starts, when no place is
 * left.
 */
export async function withNewAccountPlace<T>(
    limit: NewAccountLimit | undefined,
    work: () => Promise<T>
): Promise<T> {
    const place = limit?.take() ?? null;
    if (limit && !place) {
        throw limit.refusal();
    }

    try {
        return await work();
    } catch (error) {
        place?.release();
        throw error;
    }
}
