import type { Rally, RallyDeployment } from "./rally.js";

/** Shared rally snapshots. Recalls only date an existing deployment; they never erase a join. */
export type RallyRepository = {
    /** Also counts it in its alliance's `ralliesStarted` (see AllianceRoster). */
    insert(rally: Omit<Rally, "joins">): Promise<void>;
    addJoin(rallyId: string, join: RallyDeployment): Promise<void>;
    recall(rallyId: string, baseId: string, at: Date): Promise<void>;
    findByIds(ids: Array<string>): Promise<Array<Rally>>;
    /** Potentially active rallies in one alliance, before applying recalls and launch history. */
    outbound(allianceId: string, now: Date): Promise<Array<Rally>>;
    earliestLaunch(): Promise<Date | null>;
};
