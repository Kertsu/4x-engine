import type { PlayerAction, SavedAction } from "./player-action.js";

export type ActionKeyRepository = {
    /**
     * Saves the action's key, or returns the action that already has it. While another unit of
     * work is carrying out an action with this key, waits for it to end: its result if it
     * commits, the key if it doesn't. Waits about a second at most, and throws `SERVER_BUSY` then,
     * so that the copies of an action that hangs don't hold the connections others need.
     *
     * `Result` is what an equal request saves. Don't use the result when the hash differs.
     */
    claim<Result>(action: PlayerAction, at: Date): Promise<SavedAction<Result> | null>;
    /** Adds the result to a key this unit of work claimed. It has to survive JSON. */
    saveResult(action: PlayerAction, result: unknown): Promise<void>;
    /**
     * Deletes the account's keys, with what they saved, and returns how many. Passes over those of
     * actions in progress, which don't commit for an account whose deletion holds its bases.
     */
    deleteByAccount(accountId: string): Promise<number>;
    /** Deletes at most `limit` keys claimed before `before`. Returns how many. */
    prune(before: Date, limit: number): Promise<number>;
};
