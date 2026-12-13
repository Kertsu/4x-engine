import type { EventResult, TimedStanding } from "./event-ranking.js";
import type { EventSchedule, SlotChoice } from "./event-schedule.js";
import type { AlliancePoints, EventScope, EventWindow } from "./event.js";

/** The event schedule. A colony's progress is loaded and saved with the colony. */
export type EventRepository = {
    insertWindow(window: EventWindow): Promise<void>;
    findWindow(id: string): Promise<EventWindow | null>;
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
    /**
     * What colonies other than `exceptColonyId` gave each of `allianceIds`, per window, in windows
     * ending after `endedAfter`.
     */
    alliancePoints(
        allianceIds: Array<string>,
        endedAfter: Date,
        exceptColonyId: string
    ): Promise<Array<AlliancePoints>>;
    alliancePointsInWindow(
        windowId: string,
        allianceId: string,
        exceptColonyId: string
    ): Promise<number>;
    /** Holders of paid tiers for this alliance, including former members. */
    allianceTierClaimants(windowId: string, allianceId: string): Promise<Array<string>>;
    /**
     * Every colony's, alliance's and group's saved points in the window: provisional until each
     * colony has settled past its end.
     */
    standings(windowId: string): Promise<Record<EventScope, Array<TimedStanding>>>;
    findResult(windowId: string): Promise<EventResult | null>;
    /** The results of those of `windowIds` that are finalised. */
    results(windowIds: Array<string>): Promise<Array<EventResult>>;
    /**
     * Saves the window's result unless it has one; returns whether this call saved it. Of several
     * transactions saving one window's result, exactly one succeeds.
     */
    insertResult(result: EventResult): Promise<boolean>;
    /** Which of `windowIds` have a result. */
    finalizedWindowIds(windowIds: Array<string>): Promise<Array<string>>;
};
