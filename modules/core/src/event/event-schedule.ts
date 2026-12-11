import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { addMilliseconds, addSeconds, MS_PER_SECOND } from "../shared/time.js";
import { EventErrors } from "./event-errors.js";
import type { EventWindow } from "./event.js";

/**
 * One window per period: it starts `offsetSeconds` into each period, runs `templateId` (default:
 * the schedule's) for `durationSeconds` (default: the template's).
 */
export type ScheduleSlot = { offsetSeconds: number; templateId?: string; durationSeconds?: number };

/**
 * A recurring pattern of windows: from `anchorAt`, every `periodSeconds`, one window per slot,
 * until `untilAt` (windows starting before it). Its windows are never stored; they are computed
 * from time, with id `<scheduleId>:<startsAt ISO>`.
 */
export type EventSchedule = {
    id: string;
    templateId: string;
    anchorAt: Date;
    periodSeconds: number;
    slots: ScheduleSlot[];
    untilAt: Date | null;
    createdAt: Date;
};

/** What an operator asks for when creating a schedule. */
export type ScheduleRequest = Omit<EventSchedule, "id" | "untilAt" | "createdAt"> & {
    untilAt?: Date;
};

/** The id of the schedule's window starting at `startsAt`. */
export function scheduledWindowId(scheduleId: string, startsAt: Date): string {
    return `${scheduleId}:${startsAt.toISOString()}`;
}

/** The schedule a window id belongs to, or null for a one-off window's id. */
export function scheduleIdOf(windowId: string): string | null {
    const separator = windowId.indexOf(":");

    return separator === -1 ? null : windowId.slice(0, separator);
}

/**
 * A new schedule. Like a one-off window, it may not start in the past.
 *
 * Throws `UNKNOWN_EVENT_TEMPLATE` for a template (the schedule's or a slot's) the pack doesn't
 * have, and `INVALID_EVENT_SCHEDULE` when it starts before `now`, has no slots, a period or
 * duration that isn't a positive whole number of seconds, a slot offset outside the period or
 * shared with another slot, or an `untilAt` not after `anchorAt`.
 */
export function createSchedule(
    pack: ContentPack,
    id: string,
    request: ScheduleRequest,
    now: Date
): EventSchedule {
    for (const templateId of [
        request.templateId,
        ...request.slots.map((slot) => slot.templateId),
    ]) {
        if (
            templateId !== undefined &&
            !pack.events.some((template) => template.id === templateId)
        ) {
            throw EventErrors.UNKNOWN_EVENT_TEMPLATE(`unknown event template "${templateId}"`);
        }
    }

    if (request.anchorAt < now) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a schedule can't start in the past");
    }
    if (!isPositiveInteger(request.periodSeconds)) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("periodSeconds must be a positive whole number");
    }
    if (request.slots.length === 0) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a schedule needs at least one slot");
    }
    for (const slot of request.slots) {
        const { offsetSeconds, durationSeconds } = slot;
        if (!Number.isInteger(offsetSeconds) || offsetSeconds < 0) {
            throw EventErrors.INVALID_EVENT_SCHEDULE(
                "offsetSeconds must be a whole number, 0 or more"
            );
        }
        if (offsetSeconds >= request.periodSeconds) {
            throw EventErrors.INVALID_EVENT_SCHEDULE("a slot must start within the period");
        }
        if (durationSeconds !== undefined && !isPositiveInteger(durationSeconds)) {
            throw EventErrors.INVALID_EVENT_SCHEDULE(
                "durationSeconds must be a positive whole number"
            );
        }
    }
    if (new Set(request.slots.map((slot) => slot.offsetSeconds)).size !== request.slots.length) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("slot offsets must differ");
    }
    if (request.untilAt !== undefined && request.untilAt <= request.anchorAt) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a schedule must end after it starts");
    }

    return {
        id,
        templateId: request.templateId,
        anchorAt: request.anchorAt,
        periodSeconds: request.periodSeconds,
        slots: request.slots.toSorted((left, right) => left.offsetSeconds - right.offsetSeconds),
        untilAt: request.untilAt ?? null,
        createdAt: now,
    };
}

/** The schedule ended at `now`: windows that started keep running, no new ones start. */
export function stopSchedule(schedule: EventSchedule, now: Date): EventSchedule {
    const untilAt = schedule.untilAt !== null && schedule.untilAt <= now ? schedule.untilAt : now;

    return { ...schedule, untilAt };
}

/**
 * The schedule's windows that end after `from` and start at or before `to`, soonest start first.
 * Slots whose template the pack no longer has make no windows.
 */
export function scheduledWindows(
    pack: ContentPack,
    schedule: EventSchedule,
    from: Date,
    to: Date
): EventWindow[] {
    const periodMs = schedule.periodSeconds * MS_PER_SECOND;
    const longestMs = Math.max(
        ...schedule.slots.map(
            (slot) => slot.offsetSeconds * MS_PER_SECOND + slotDurationMs(pack, schedule, slot)
        )
    );
    const anchorMs = schedule.anchorAt.getTime();
    const firstPeriod = Math.max(0, Math.floor((from.getTime() - longestMs - anchorMs) / periodMs));
    const lastPeriod = Math.floor((to.getTime() - anchorMs) / periodMs);

    const windows: EventWindow[] = [];
    for (let period = firstPeriod; period <= lastPeriod; period++) {
        for (const slot of schedule.slots) {
            const window = windowAt(pack, schedule, slot, anchorMs + period * periodMs);
            if (window && window.endsAt > from && window.startsAt <= to) {
                windows.push(window);
            }
        }
    }

    return windows;
}

/** The schedule's window with `windowId`, or null when none of its slots makes it. */
export function findScheduledWindow(
    pack: ContentPack,
    schedule: EventSchedule,
    windowId: string
): EventWindow | null {
    const prefix = `${schedule.id}:`;
    const startsAt = new Date(windowId.slice(prefix.length));
    if (!windowId.startsWith(prefix) || Number.isNaN(startsAt.getTime())) {
        return null;
    }

    const periodMs = schedule.periodSeconds * MS_PER_SECOND;
    const sinceAnchor = startsAt.getTime() - schedule.anchorAt.getTime();
    const periodStart = startsAt.getTime() - (sinceAnchor % periodMs);
    const slot = schedule.slots.find(
        (candidate) => candidate.offsetSeconds * MS_PER_SECOND === sinceAnchor % periodMs
    );
    const window = sinceAnchor >= 0 && slot ? windowAt(pack, schedule, slot, periodStart) : null;

    return window?.id === windowId ? window : null;
}

/**
 * Adds to the colony the schedules' windows that can take its facts up to `now` (ending after its
 * last settle, started by `now`) and that it doesn't already have, with no points yet.
 */
export function withScheduledWindows(
    pack: ContentPack,
    colony: Colony,
    schedules: EventSchedule[],
    now: Date
): Colony {
    const known = new Set(colony.events.map((progress) => progress.window.id));
    const added = schedules
        .flatMap((schedule) => scheduledWindows(pack, schedule, colony.resourcesAt, now))
        .filter((window) => !known.has(window.id))
        .map((window) => ({ window, points: 0, claimedTiers: [], delivered: false }));

    return added.length > 0 ? { ...colony, events: [...colony.events, ...added] } : colony;
}

/** The slot's window in the period starting at `periodStartMs`, or null past untilAt. */
function windowAt(
    pack: ContentPack,
    schedule: EventSchedule,
    slot: ScheduleSlot,
    periodStartMs: number
): EventWindow | null {
    const startsAt = addSeconds(new Date(periodStartMs), slot.offsetSeconds);
    const templateId = slot.templateId ?? schedule.templateId;
    const durationMs = slotDurationMs(pack, schedule, slot);
    if (durationMs === 0 || (schedule.untilAt !== null && startsAt >= schedule.untilAt)) {
        return null;
    }

    return {
        id: scheduledWindowId(schedule.id, startsAt),
        templateId,
        startsAt,
        endsAt: addMilliseconds(startsAt, durationMs),
        createdAt: schedule.createdAt,
    };
}

/** The slot's window length, or 0 when its template is gone from the pack. */
function slotDurationMs(pack: ContentPack, schedule: EventSchedule, slot: ScheduleSlot): number {
    const templateId = slot.templateId ?? schedule.templateId;
    const template = pack.events.find((candidate) => candidate.id === templateId);
    if (!template) {
        return 0;
    }

    return (slot.durationSeconds ?? template.durationSeconds) * MS_PER_SECOND;
}

function isPositiveInteger(value: number): boolean {
    return Number.isInteger(value) && value > 0;
}
