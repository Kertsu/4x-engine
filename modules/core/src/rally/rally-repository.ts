import type { Rally, RallyDeployment } from "./rally.js";

/** Shared rally snapshots. Recalls only date an existing deployment; they never erase a join. */
export type RallyRepository = {
    /** Also counts it in its alliance's `ralliesStarted` (see AllianceRoster). */
    insert(rally: Omit<Rally, "joins">): Promise<void>;
    addJoin(rallyId: string, join: RallyDeployment): Promise<void>;
    recall(rallyId: string, baseId: string, at: Date): Promise<void>;
    findByIds(ids: Array<string>): Promise<Array<Rally>>;
    /**
     * The alliance's rallies that haven't landed by `now`, before applying recalls and launch
     * history. One that starts later is among them: a server whose clock is ahead took it.
     */
    outbound(allianceId: string, now: Date): Promise<Array<Rally>>;
    earliestLaunch(): Promise<Date | null>;
};
