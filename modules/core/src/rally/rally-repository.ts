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
    insert(rally: Omit<Rally, "joins" | "roster">): Promise<void>;
    addJoin(rallyId: string, join: RallyDeployment): Promise<void>;
    recall(rallyId: string, baseId: string, at: Date): Promise<void>;
    /** Saves who sets out, once: nobody when the leader is gone (see Rally.roster). */
    launch(rallyId: string, roster: ReadonlyArray<string>): Promise<void>;
    /**
     * The services' unit of work processes the launch of each that is due before it returns them
     * (see ArrivalGuard in application), so a settle always has the roster a landing needs.
     */
    findByIds(ids: Array<string>): Promise<Array<Rally>>;
    /**
     * Those of `ids` of which it is decided who lands, as they are: whose launch is processed, or
     * that were called off before. For a view, which waits for no launch.
     */
    findDecided(ids: Array<string>): Promise<Array<Rally>>;
    /**
     * The alliance's rallies that haven't landed by `now`, before applying recalls. One that starts
     * later is among them: a server whose clock is ahead took it.
     */
    outbound(allianceId: string, now: Date): Promise<Array<Rally>>;
    /**
     * Deletes the rallies on bases that were to land before `before`, with their joins, once
     * nothing of them is on the list and everyone in them has saved a result (or no longer keeps
     * the march); returns how many. One on a spawn goes with its arrival there.
     */
    pruneOnBases(before: Date): Promise<number>;
    /**
     * The bases whose settle works out something that a membership change can alter: whether the
     * two sides are allied when a rally that has launched, of any alliance, lands at a base. For
     * each such rally with a changing base as its leader or its target, everybody in its roster and
     * the target. Whatever an arrival judges, such as who sets out at a launch or an attack by a
     * march alone, isn't among them: that is judged once and saves every side.
     *
     * Also each changing base that a server whose clock is ahead has launched a rally of the
     * alliance with, or without, before `after` reached the launch: the change comes after that.
     *
     * Whoever adds to them locks one of the changing bases: a launch lists its leader, its joiners
     * and its target.
     */
    basesReplaying(change: MembershipChange): Promise<Array<string>>;
};
