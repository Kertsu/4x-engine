import type { LockWait } from "../base/base-repository.js";
import type { EventDefinition } from "./event-definition.js";
import type { EventResult, RankedStanding, RankingCursor } from "./event-ranking.js";
import type { EventSchedule, SlotChoice } from "./event-schedule.js";
import type { AlliancePoints, EventWindow, TierScope } from "./event.js";

/** Which alliance totals to read; see EventRepository.alliancePoints. */
export type AlliancePointsQuery = {
    allianceIds: Array<string>;
    /** Leaves out windows that ended before this and are not finalised. */
    endedSince: Date;
    /** Leaves out finalised windows whose claim period ended before this. */
    claimableSince: Date;
    /** Left out of the totals of windows that are not finalised. */
    exceptBaseId: string;
};

/**
 * One of a window's rankings: the bases or the alliances of one home world, or all worlds. Every
 * world has a first place of its own in the first two.
 */
export type RankingKey = { scope: TierScope; worldId: string } | { scope: "world" };

/** Which part of one of a window's rankings to read. */
export type RankingQuery = RankingKey & {
    /** The live ranking of all worlds has only those the window is for. */
    window: Pick<EventWindow, "id" | "worldIds">;
    /** The frozen ranking, or the live one of what bases have saved. */
    final: boolean;
    /** Starts after this place. */
    after?: RankingCursor;
    /** Left out: to the end. */
    limit?: number;
    /** Whose own entry to add, wherever it ranks. */
    ownId?: string | null;
};

export type RankingPage = {
    entries: Array<RankedStanding & RankingCursor>;
    /** The entry of `ownId`, or null when it has no place. */
    own: RankedStanding | null;
};

/** One base's progress in one window. */
export type ProgressKey = { baseId: string; windowId: string };

/**
 * Windows the freeze cursor passed without a result because the pack lacked their template: those
 * of the one-off window or the schedule `id` that end after `since` and by `through`.
 */
export type PassedWindows = {
    kind: "window" | "schedule";
    id: string;
    since: Date;
    through: Date;
};

/** The event schedule. A base's progress is loaded and saved with the base. */
export type EventRepository = {
    insertWindow(window: EventWindow): Promise<void>;
    /** The one-off windows among `ids`. */
    windowsByIds(ids: Array<string>): Promise<Array<EventWindow>>;
    /** Every window, soonest start first. */
    windows(): Promise<Array<EventWindow>>;
    /** Windows that end after `after`, soonest start first; with `worldId`, only those for it. */
    windowsEndingAfter(after: Date, worldId?: string): Promise<Array<EventWindow>>;
    /** One-off windows that end after `after` and by `upTo`. */
    windowsEndingBetween(after: Date, upTo: Date): Promise<Array<EventWindow>>;
    /** Deletes a one-off window; returns whether it was there. */
    deleteWindow(id: string): Promise<boolean>;
    insertSchedule(schedule: EventSchedule): Promise<void>;
    findSchedule(id: string): Promise<EventSchedule | null>;
    /**
     * The same, and locks its row until the transaction ends, so that two changes of a schedule
     * come one after the other. Only an operator's change takes it, and no other lock with it.
     */
    findScheduleForUpdate(id: string): Promise<EventSchedule | null>;
    /**
     * Every schedule, or with `worldId` only those for it, earliest anchor first. Schedules are
     * loaded with their choices.
     */
    schedules(worldId?: string): Promise<Array<EventSchedule>>;
    /** Stores a schedule's new `untilAt`; nothing else about a schedule changes. */
    updateSchedule(schedule: EventSchedule): Promise<void>;
    deleteSchedule(id: string): Promise<void>;
    /** Adds a choice for one of the schedule's selective slots; its choices are otherwise kept. */
    insertChoice(scheduleId: string, choice: SlotChoice): Promise<void>;
    /** Those of `ids` that have fixed times; see SavedWindows. */
    savedWindows(ids: Array<string>): Promise<Array<EventWindow>>;
    /**
     * The alliances' points per window: frozen totals of finalised windows, and for the others what
     * every base but `exceptBaseId` has saved. One read of the database, so a window finalised
     * meanwhile is in it once, either way.
     */
    alliancePoints(query: AlliancePointsQuery): Promise<Array<AlliancePoints>>;
    /** What every base but `exceptBaseId` has saved for the alliance, which is in `worldId`. */
    alliancePointsInWindow(
        windowId: string,
        alliance: { id: string; worldId: string },
        exceptBaseId: string
    ): Promise<number>;
    /** Holders of paid tiers for this alliance, including former members. */
    allianceTierClaimants(windowId: string, allianceId: string): Promise<Array<string>>;
    /**
     * A page of a ranking. The live one is provisional until each base has settled past the
     * window's end.
     */
    ranking(query: RankingQuery): Promise<RankingPage>;
    /** The frozen places down to `lastRank` of every world's ranking in the scope, best first. */
    frozenPlaces(
        windowId: string,
        scope: TierScope,
        lastRank: number
    ): Promise<Array<RankedStanding>>;
    findResult(windowId: string): Promise<EventResult | null>;
    /** Which of `windowIds` have a result. */
    finalizedWindowIds(windowIds: Array<string>): Promise<Array<string>>;
    /**
     * Saves `definition` as the window's snapshot unless it has one, and returns the one it has, as
     * the freeze does for a window nothing scored in. Waits for a transaction that is taking the
     * window's snapshot at the same moment, so a window gets one snapshot, for good. Every window
     * this repository, or a base, gives back carries its snapshot, but those of
     * resultsWithRankings, which only cleanup reads.
     */
    takeSnapshot(windowId: string, definition: EventDefinition): Promise<EventDefinition>;
    /**
     * The snapshots that the bases this work saves need are taken at its end, all in one order
     * for every work, after anything else it does. Another transaction may be taking the same one:
     * this gives up on it after `wait`, instead of the ordinary limit of a lock. The work then
     * fails with `SERVER_BUSY` and saves nothing.
     */
    limitSnapshotWait(wait: LockWait): void;
    /**
     * Takes the lock of each window until the transaction ends, in one order for all. Freezing a
     * window and refunding points in it both take it, so one waits for the other. Locks no row.
     */
    lockWindows(windowIds: Array<string>): Promise<void>;
    /**
     * Saves the window's result and freezes the rankings of every world it is for, unless it has a
     * result; returns whether this call did. Of several transactions freezing one window, exactly
     * one succeeds. `window` carries its claimEndsAt. Locks no base.
     */
    finalize(window: Required<Omit<EventWindow, "snapshot">>, at: Date): Promise<boolean>;
    /**
     * Windows without a result that bases have saved points in, or that a match counts, whatever
     * their end, with the latest end their points were saved with (null for a one-off window, whose
     * end is in event_windows, and for one nobody scored in). Reads one index entry per window that
     * has points, not their rows.
     */
    unfrozenWindows(): Promise<Array<{ windowId: string; savedEndsAt: Date | null }>>;
    /**
     * Every window that ends by this time and that the pack has has a result, or null before the
     * first freeze. Only ever moves forward.
     */
    frozenThrough(): Promise<Date | null>;
    /** Moves frozenThrough to `to`, unless it is past that already. */
    advanceFrozenThrough(to: Date): Promise<void>;
    /** Every record of windows the cursor passed without a result; see PassedWindows. */
    passedWindows(): Promise<Array<PassedWindows>>;
    /** The earliest `since` of passedWindows, or null when there is none. */
    passedSince(): Promise<Date | null>;
    /**
     * Records these windows as passed: for a source with a record already, its span grows to
     * cover both.
     */
    notePassed(passed: Array<PassedWindows>): Promise<void>;
    /**
     * Notes that the windows of the record that end by `lookedThrough` have been looked at, unless
     * its `since` is no longer `passed.since`; removes the record once that covers its `through`.
     */
    notePassedLookedAt(passed: PassedWindows, lookedThrough: Date): Promise<void>;
    /** The bases that failed to settle before the window could freeze, since when. */
    settleFailures(windowId: string): Promise<Map<string, Date>>;
    /** Notes that the base failed to settle at `at`, unless it is noted already; returns whether it was new. */
    recordSettleFailure(windowId: string, baseId: string, at: Date): Promise<boolean>;
    /** Forgets the failures of these bases, or of every base, for the window. */
    clearSettleFailures(windowId: string, baseIds?: Array<string>): Promise<void>;
    /**
     * Up to `limit` progresses nothing needs any more: their window is finalised, its claim period
     * ended before `before`, and the base was saved past that end with its tiers delivered. None
     * of that can change back.
     */
    finishedProgress(before: Date, limit: number): Promise<Array<ProgressKey>>;
    /** Deletes progresses with their points and claims. Returns how many. */
    deleteProgress(keys: Array<ProgressKey>): Promise<number>;
    /** Results of windows that ended by `endedBy` whose leaderboards can still be read. */
    resultsWithRankings(endedBy: Date): Promise<Array<EventResult>>;
    /** Closes the leaderboards of these windows for good, so their rankings can go. */
    closeRankings(windowIds: Array<string>): Promise<void>;
    /** Windows whose leaderboards are closed and whose rankings aren't all gone. */
    closedRankingIds(): Promise<Array<string>>;
    /**
     * Deletes up to `limit` ranks of a window whose leaderboards are closed, and returns how many.
     * Alliance totals stay: they pay members who return later. So do the world totals of a window
     * that a match counts, as a match and its season are worked out from them when they are read.
     */
    deleteRanks(windowId: string, limit: number): Promise<number>;
};
