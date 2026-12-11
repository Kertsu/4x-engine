import type { EventWindow } from "./event.js";

/** The event schedule. A colony's progress is loaded and saved with the colony. */
export type EventRepository = {
    insertWindow(window: EventWindow): Promise<void>;
    findWindow(id: string): Promise<EventWindow | null>;
    /** Every window, soonest start first. */
    windows(): Promise<EventWindow[]>;
    /** Windows that end after `after`, soonest start first. */
    windowsEndingAfter(after: Date): Promise<EventWindow[]>;
    deleteWindow(id: string): Promise<void>;
};
