import type { EventSchedule } from "./event-schedule.js";
import type { AlliancePoints, EventWindow } from "./event.js";

/** The event schedule. A colony's progress is loaded and saved with the colony. */
export type EventRepository = {
    insertWindow(window: EventWindow): Promise<void>;
    findWindow(id: string): Promise<EventWindow | null>;
    /** Every window, soonest start first. */
    windows(): Promise<EventWindow[]>;
    /** Windows that end after `after`, soonest start first. */
    windowsEndingAfter(after: Date): Promise<EventWindow[]>;
    deleteWindow(id: string): Promise<void>;
    insertSchedule(schedule: EventSchedule): Promise<void>;
    findSchedule(id: string): Promise<EventSchedule | null>;
    /** Every schedule, earliest anchor first. */
    schedules(): Promise<EventSchedule[]>;
    /** Stores a schedule's new `untilAt`; nothing else about a schedule changes. */
    updateSchedule(schedule: EventSchedule): Promise<void>;
    deleteSchedule(id: string): Promise<void>;
    /**
     * What colonies other than `exceptColonyId` gave each of `allianceIds`, per window, in windows
     * ending after `endedAfter`.
     */
    alliancePoints(
        allianceIds: string[],
        endedAfter: Date,
        exceptColonyId: string
    ): Promise<AlliancePoints[]>;
};
