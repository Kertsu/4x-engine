import type { Rally, RallyDeployment } from "./rally.js";

/** Bases that join or leave an alliance, or found one (null), at a moment after `after`. */
export type MembershipChange = {
    allianceId: string | null;
    baseIds: ReadonlyArray<string>;
    after: Date;
};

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
    /**
     * The bases whose settle works out something that a membership change can alter, those that
     * change among them only if they are involved themselves: who is in a rally of the alliance
     * that hasn't launched, and whether the two sides are allied at the landing of an attack on a
     * base, by a rally of any alliance or a march. For each, its attacker or leader, its joiners
     * and its target. Whoever adds to them locks one of the changing bases, or the alliance.
     */
    basesReplaying(change: MembershipChange): Promise<Array<string>>;
    earliestLaunch(): Promise<Date | null>;
};
