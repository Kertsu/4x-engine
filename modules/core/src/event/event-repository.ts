import type { EventResult, RankedStanding, RankingCursor } from "./event-ranking.js";
import type { EventSchedule, SlotChoice } from "./event-schedule.js";
import type { AlliancePoints, EventScope, EventWindow } from "./event.js";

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

/** Which part of a window's ranking in one scope to read. */
export type RankingQuery = {
    windowId: string;
    scope: EventScope;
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

/** The event schedule. A base's progress is loaded and saved with the base. */
export type EventRepository = {
    insertWindow(window: EventWindow): Promise<void>;
    /** The one-off windows among `ids`. */
    windowsByIds(ids: Array<string>): Promise<Array<EventWindow>>;
    /** Every window, soonest start first. */
    windows(): Promise<Array<EventWindow>>;
    /** Windows that end after `after`, soonest start first. */
    windowsEndingAfter(after: Date): Promise<Array<EventWindow>>;
    deleteWindow(id: string): Promise<void>;
    insertSchedule(schedule: EventSchedule): Promise<void>;
    findSchedule(id: string): Promise<EventSchedule | null>;
    /** Every schedule, earliest anchor first. Schedules are loaded with their choices. */
    schedules(): Promise<Array<EventSchedule>>;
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
    alliancePointsInWindow(
        windowId: string,
        allianceId: string,
        exceptBaseId: string
    ): Promise<number>;
    /** Holders of paid tiers for this alliance, including former members. */
    allianceTierClaimants(windowId: string, allianceId: string): Promise<Array<string>>;
    /**
     * A page of a ranking. The live one is provisional until each base has settled past the
     * window's end.
     */
    ranking(query: RankingQuery): Promise<RankingPage>;
    findResult(windowId: string): Promise<EventResult | null>;
    /** Which of `windowIds` have a result. */
    finalizedWindowIds(windowIds: Array<string>): Promise<Array<string>>;
    /**
     * Saves the window's result and freezes its rankings, unless it has a result; returns whether
     * this call did. Of several transactions finalising one window, exactly one succeeds. `window`
     * carries its claimEndsAt.
     */
    finalize(window: Required<EventWindow>, at: Date): Promise<boolean>;
};
