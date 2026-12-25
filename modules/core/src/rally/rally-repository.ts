import type { Rally, RallyDeployment } from "./rally.js";

/** Shared rally snapshots. Recalls only date an existing deployment; they never erase a join. */
export type RallyRepository = {
    /** Also counts it in its alliance's `ralliesStarted` (see AllianceRoster). */
    insert(rally: Omit<Rally, "joins" | "roster">): Promise<void>;
    addJoin(rallyId: string, join: RallyDeployment): Promise<void>;
    recall(rallyId: string, baseId: string, at: Date): Promise<void>;
    /** Saves who sets out, once: nobody when the leader is gone (see Rally.roster). */
    launch(rallyId: string, roster: ReadonlyArray<string>): Promise<void>;
    findByIds(ids: Array<string>): Promise<Array<Rally>>;
    /**
     * The alliance's rallies that haven't landed by `now`, before applying recalls. One that starts
     * later is among them: a server whose clock is ahead took it.
     */
    outbound(allianceId: string, now: Date): Promise<Array<Rally>>;
    /**
     * Deletes the rallies that were to land before `before`, with their joins, once nothing of them
     * is on the list and everyone in them has saved a result (or no longer keeps the march);
     * returns how many.
     */
    prune(before: Date): Promise<number>;
};
