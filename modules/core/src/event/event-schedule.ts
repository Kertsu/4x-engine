import type { Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { requireNotRetired } from "../content/retired.js";
import { addMilliseconds, addSeconds, capTime, LAST_TIME, MS_PER_SECOND } from "../shared/time.js";
import { EventErrors } from "./event-errors.js";
import {
    areDistinctWorlds,
    emptyProgress,
    isForWorld,
    windowRuns,
    type EventWindow,
} from "./event.js";

/**
 * One window per period: it starts `offsetSeconds` into each period, runs `templateId` (default:
 * the schedule's) for `durationSeconds` (default: the template's).
 *
 * A selective slot lists `options`: each window runs the option last chosen before its cutoff,
 * `cutoffSeconds` (default 0) before it starts, or the slot's template when none was chosen yet.
 */
export type ScheduleSlot = {
    offsetSeconds: number;
    templateId?: string;
    durationSeconds?: number;
    options?: Array<string>;
    cutoffSeconds?: number;
};

/** A choice of template for a selective slot, applying to windows whose cutoff is after it. */
export type SlotChoice = { offsetSeconds: number; templateId: string; chosenAt: Date };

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
    slots: Array<ScheduleSlot>;
    untilAt: Date | null;
    createdAt: Date;
    /** Choices for its selective slots, oldest first. */
    choices: Array<SlotChoice>;
    /** The worlds each of its windows is for; see EventWindow. */
    worldIds: Array<string> | null;
};

/**
 * Windows as they were saved, by id. A scheduled window is computed from the pack, and a new pack
 * can change its template's length. So its times are fixed once a base has saved points in it, and
 * those of any window, with its claim period, once it is finalised. These go before computed ones.
 */
export type SavedWindows = ReadonlyMap<string, EventWindow>;

/** What an operator asks for when creating a schedule; `worldIds` defaults to null. */
export type ScheduleRequest = Omit<
    EventSchedule,
    "id" | "untilAt" | "createdAt" | "choices" | "worldIds"
> & {
    untilAt?: Date;
    worldIds?: Array<string> | null;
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
 * have, `RETIRED` for one it retired, and `INVALID_EVENT_SCHEDULE` when it starts before `now`,
 * has no slots, a period or duration that isn't a positive whole number of seconds, a slot offset
 * outside the period or shared with another slot, an `untilAt` not after `anchorAt`, `worldIds`
 * that are empty or repeat, or a selective slot whose options are empty, repeat, or leave out its
 * default, or whose cutoff isn't a whole number, 0 or more (a cutoff on a slot that isn't selective
 * is rejected too). Whether the worlds exist is for the caller to check.
 */
export function createSchedule(
    pack: ContentPack,
    id: string,
    request: ScheduleRequest,
    now: Date
): EventSchedule {
    for (const templateId of [
        request.templateId,
        ...request.slots.flatMap((slot) => [slot.templateId, ...(slot.options ?? [])]),
    ]) {
        if (templateId === undefined) {
            continue;
        }
        const template = pack.events.find((candidate) => candidate.id === templateId);
        if (!template) {
            throw EventErrors.UNKNOWN_EVENT_TEMPLATE(`unknown event template "${templateId}"`);
        }
        requireNotRetired("event", template);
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
        requireValidOptions(slot, request.templateId);
    }
    if (new Set(request.slots.map((slot) => slot.offsetSeconds)).size !== request.slots.length) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("slot offsets must differ");
    }
    if (request.untilAt !== undefined && request.untilAt <= request.anchorAt) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a schedule must end after it starts");
    }
    const worldIds = request.worldIds ?? null;
    if (!areDistinctWorlds(worldIds)) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("worldIds must be distinct, at least one");
    }

    return {
        id,
        templateId: request.templateId,
        anchorAt: request.anchorAt,
        periodSeconds: request.periodSeconds,
        slots: request.slots.toSorted((left, right) => left.offsetSeconds - right.offsetSeconds),
        untilAt: request.untilAt ?? null,
        createdAt: now,
        choices: [],
        worldIds,
    };
}

/**
 * A choice of `templateId` for the schedule's selective slot at `offsetSeconds`, made at `now`.
 * It applies to every window whose cutoff is after `now`, until a later choice.
 *
 * Throws `INVALID_EVENT_CHOICE` when the schedule has no selective slot at that offset, or the
 * slot doesn't offer `templateId`.
 */
export function chooseSlotTemplate(
    schedule: EventSchedule,
    offsetSeconds: number,
    templateId: string,
    now: Date
): SlotChoice {
    const slot = schedule.slots.find((candidate) => candidate.offsetSeconds === offsetSeconds);
    if (!slot?.options) {
        throw EventErrors.INVALID_EVENT_CHOICE(`no selective slot at offset ${offsetSeconds}`);
    }
    if (!slot.options.includes(templateId)) {
        throw EventErrors.INVALID_EVENT_CHOICE(`the slot doesn't offer "${templateId}"`);
    }

    return { offsetSeconds, templateId, chosenAt: now };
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
): Array<EventWindow> {
    const periodMs = schedule.periodSeconds * MS_PER_SECOND;
    const longestMs = Math.max(
        ...schedule.slots.flatMap((slot) =>
            (slot.options ?? [defaultTemplateId(schedule, slot)]).map(
                (templateId) =>
                    slot.offsetSeconds * MS_PER_SECOND + slotDurationMs(pack, slot, templateId)
            )
        )
    );
    const anchorMs = schedule.anchorAt.getTime();
    const firstPeriod = Math.max(0, Math.floor((from.getTime() - longestMs - anchorMs) / periodMs));
    const lastPeriod = Math.floor((to.getTime() - anchorMs) / periodMs);

    const windows: Array<EventWindow> = [];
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
 * The schedule's windows that run a template the pack doesn't have and start at or after `from`
 * and by `to`, soonest start first, as ids with their starts. Their length comes from the missing
 * template, so their ends are unknown; their starts and templates aren't. Lists nothing, at once,
 * when the pack has every template the schedule names.
 */
export function* windowsWithoutTemplate(
    pack: ContentPack,
    schedule: EventSchedule,
    from: Date,
    to: Date
): Generator<{ id: string; startsAt: Date }> {
    const known = new Set(pack.events.map((template) => template.id));
    const named = [
        ...schedule.slots.map((slot) => defaultTemplateId(schedule, slot)),
        ...schedule.choices.map((choice) => choice.templateId),
    ];
    if (named.every((templateId) => known.has(templateId))) {
        return;
    }

    const periodMs = schedule.periodSeconds * MS_PER_SECOND;
    const anchorMs = schedule.anchorAt.getTime();
    const firstPeriod = Math.max(0, Math.floor((from.getTime() - anchorMs) / periodMs));
    const lastPeriod = Math.floor((to.getTime() - anchorMs) / periodMs);
    for (let period = firstPeriod; period <= lastPeriod; period++) {
        for (const slot of schedule.slots) {
            const startsAt = addSeconds(new Date(anchorMs + period * periodMs), slot.offsetSeconds);
            if (schedule.untilAt !== null && startsAt >= schedule.untilAt) {
                return;
            }
            if (
                startsAt >= from &&
                startsAt <= to &&
                !known.has(templateAt(schedule, slot, startsAt))
            ) {
                yield { id: scheduledWindowId(schedule.id, startsAt), startsAt };
            }
        }
    }
}

/**
 * The windows of the schedules for the base's home world that can take the base's facts up to `now`
 * (ending after its last settle, started by `now`) and that it doesn't already have.
 */
export function missingScheduledWindows(
    pack: ContentPack,
    base: Base,
    schedules: Array<EventSchedule>,
    now: Date
): Array<EventWindow> {
    const known = new Set(base.events.map((progress) => progress.window.id));

    return schedules
        .filter((schedule) => isForWorld(schedule, base.homeWorldId))
        .flatMap((schedule) => scheduledWindows(pack, schedule, base.resourcesAt, now))
        .filter((window) => !known.has(window.id));
}

/**
 * Adds missingScheduledWindows to the base, with no points yet, but for those that don't run (see
 * windowRuns). One that `savedWindows` has goes by its times there, and is left out when it ended
 * by the base's last settle: a pack that makes its template longer doesn't open it again.
 */
export function withScheduledWindows(
    pack: ContentPack,
    base: Base,
    { schedules, savedWindows }: { schedules: Array<EventSchedule>; savedWindows: SavedWindows },
    now: Date
): Base {
    const added = missingScheduledWindows(pack, base, schedules, now)
        .filter((window) => windowRuns(pack, window))
        .map((window) => savedWindows.get(window.id) ?? window)
        .filter((window) => window.endsAt > base.resourcesAt)
        .map(emptyProgress);

    return added.length > 0 ? { ...base, events: [...base.events, ...added] } : base;
}

/**
 * The slot's window in the period starting at `periodStartMs`, or null past untilAt or when it
 * wouldn't start before LAST_TIME, where a window ends at the latest.
 */
function windowAt(
    pack: ContentPack,
    schedule: EventSchedule,
    slot: ScheduleSlot,
    periodStartMs: number
): EventWindow | null {
    const startsAt = addSeconds(new Date(periodStartMs), slot.offsetSeconds);
    const templateId = templateAt(schedule, slot, startsAt);
    const durationMs = slotDurationMs(pack, slot, templateId);
    if (
        durationMs === 0 ||
        startsAt >= LAST_TIME ||
        (schedule.untilAt !== null && startsAt >= schedule.untilAt)
    ) {
        return null;
    }

    return {
        id: scheduledWindowId(schedule.id, startsAt),
        templateId,
        startsAt,
        endsAt: capTime(addMilliseconds(startsAt, durationMs)),
        createdAt: schedule.createdAt,
        worldIds: schedule.worldIds,
    };
}

/** The template the slot's window starting at `startsAt` runs. */
function templateAt(schedule: EventSchedule, slot: ScheduleSlot, startsAt: Date): string {
    if (!slot.options) {
        return defaultTemplateId(schedule, slot);
    }

    const cutoff = addSeconds(startsAt, -(slot.cutoffSeconds ?? 0));
    const chosen = schedule.choices.findLast(
        (choice) => choice.offsetSeconds === slot.offsetSeconds && choice.chosenAt < cutoff
    );

    return chosen?.templateId ?? defaultTemplateId(schedule, slot);
}

function defaultTemplateId(schedule: Pick<EventSchedule, "templateId">, slot: ScheduleSlot) {
    return slot.templateId ?? schedule.templateId;
}

/** Throws `INVALID_EVENT_SCHEDULE` for a selective slot's bad options or cutoff. */
function requireValidOptions(slot: ScheduleSlot, scheduleTemplateId: string): void {
    const { options, cutoffSeconds } = slot;
    if (options === undefined) {
        if (cutoffSeconds !== undefined) {
            throw EventErrors.INVALID_EVENT_SCHEDULE("only a slot with options has a cutoff");
        }
        return;
    }

    if (options.length === 0 || new Set(options).size !== options.length) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a slot's options must be distinct, at least one");
    }
    if (!options.includes(defaultTemplateId({ templateId: scheduleTemplateId }, slot))) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("a slot's default template must be an option");
    }
    if (cutoffSeconds !== undefined && (!Number.isInteger(cutoffSeconds) || cutoffSeconds < 0)) {
        throw EventErrors.INVALID_EVENT_SCHEDULE("cutoffSeconds must be a whole number, 0 or more");
    }
}

/** The slot's window length running `templateId`, or 0 when the template is gone from the pack. */
function slotDurationMs(pack: ContentPack, slot: ScheduleSlot, templateId: string): number {
    const template = pack.events.find((candidate) => candidate.id === templateId);
    if (!template) {
        return 0;
    }

    return (slot.durationSeconds ?? template.durationSeconds) * MS_PER_SECOND;
}

function isPositiveInteger(value: number): boolean {
    return Number.isInteger(value) && value > 0;
}
