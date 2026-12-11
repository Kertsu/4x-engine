import type { EventState, EventStatus, EventWindow, Requirement } from "@4x-engine/core";

/** A scheduled window as a client (or operator) sees it. */
export type EventWindowView = {
    id: string;
    templateId: string;
    startsAt: string;
    endsAt: string;
    createdAt: string;
};

/** A window and its state now. */
export type EventView = EventWindowView & { state: EventState; claimEndsAt: string };

/** A colony's standing in one window. */
export type ColonyEventView = Omit<EventStatus, "startsAt" | "endsAt" | "claimEndsAt" | "unmet"> & {
    startsAt: string;
    endsAt: string;
    claimEndsAt: string;
    unmet: Requirement[];
};

export function toEventWindowView(window: EventWindow): EventWindowView {
    return {
        id: window.id,
        templateId: window.templateId,
        startsAt: window.startsAt.toISOString(),
        endsAt: window.endsAt.toISOString(),
        createdAt: window.createdAt.toISOString(),
    };
}

export function toColonyEventView(status: EventStatus): ColonyEventView {
    return {
        ...status,
        startsAt: status.startsAt.toISOString(),
        endsAt: status.endsAt.toISOString(),
        claimEndsAt: status.claimEndsAt.toISOString(),
    };
}
