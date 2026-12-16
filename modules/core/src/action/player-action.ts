/**
 * A change a player asked for. The client makes a new `key` for each tap and sends the same one
 * when it tries again, so a request that arrives twice is recognised.
 */
export type PlayerAction = {
    accountId: string;
    /** Any UUID. Nothing is read from it: it comes from the client. */
    key: string;
    /** Stands for what was asked, so the same key on something else is noticed. */
    requestHash: string;
};

/** An action that was carried out, with what a repeat of it answers. */
export type SavedAction<Result> = Pick<PlayerAction, "requestHash"> & { result: Result };
