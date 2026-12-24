import type { Scout } from "./scout.js";

export type ScoutRepository = {
    insert(scout: Scout): Promise<void>;
    findById(id: string): Promise<Scout | null>;
    recall(scout: Scout): Promise<void>;
    /** Sent scouts still away, ordered by dispatch time then id. */
    outgoing(baseId: string, now: Date): Promise<Array<Scout>>;
    /** Deletes those home before `before` whose landing isn't on the list any more. */
    prune(before: Date): Promise<number>;
};
