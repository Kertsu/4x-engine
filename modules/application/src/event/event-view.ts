import type {
    EventSchedule,
    EventState,
    EventStatus,
    EventWindow,
    Requirement,
    ScheduleSlot,
} from "@4x-engine/core";

/** A scheduled window as a client (or operator) sees it. */
export type EventWindowView = {
    id: string;
    templateId: string;
    startsAt: string;
    endsAt: string;
    createdAt: string;
    /** The worlds it is for, or null for every world. */
    worldIds: Array<string> | null;
};

/** A window and its state now; `retired` is set on a window of a retired template. */
export type EventView = EventWindowView & {
    state: EventState;
    claimEndsAt: string;
    retired?: true;
};

/** A base's standing in one window, and its current alliance's (null outside one). */
export type BaseEventView = Omit<EventStatus, "startsAt" | "endsAt" | "claimEndsAt" | "unmet"> & {
    startsAt: string;
    endsAt: string;
    claimEndsAt: string;
    unmet: Array<Requirement>;
};

export function toEventWindowView(window: EventWindow): EventWindowView {
    return {
        id: window.id,
        templateId: window.templateId,
        startsAt: window.startsAt.toISOString(),
        endsAt: window.endsAt.toISOString(),
        createdAt: window.createdAt.toISOString(),
        worldIds: window.worldIds,
    };
}

export function toBaseEventView(status: EventStatus): BaseEventView {
    return {
        ...status,
        startsAt: status.startsAt.toISOString(),
        endsAt: status.endsAt.toISOString(),
        claimEndsAt: status.claimEndsAt.toISOString(),
    };
}

/** A recurring schedule as an operator sees it. */
export type EventScheduleView = {
    id: string;
    templateId: string;
    anchorAt: string;
    periodSeconds: number;
    slots: Array<ScheduleSlot>;
    untilAt: string | null;
    createdAt: string;
    /** Choices for its selective slots, oldest first. */
    choices: Array<{ offsetSeconds: number; templateId: string; chosenAt: string }>;
    /** The worlds its windows are for, or null for every world. */
    worldIds: Array<string> | null;
};

export function toEventScheduleView(schedule: EventSchedule): EventScheduleView {
    return {
        ...schedule,
        anchorAt: schedule.anchorAt.toISOString(),
        untilAt: schedule.untilAt?.toISOString() ?? null,
        createdAt: schedule.createdAt.toISOString(),
        choices: schedule.choices.map((choice) => ({
            ...choice,
            chosenAt: choice.chosenAt.toISOString(),
        })),
    };
}
