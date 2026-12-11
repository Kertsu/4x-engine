import { randomUUID } from "node:crypto";

import {
    addSeconds,
    allianceAt,
    claimEndsAt,
    createSchedule,
    findScheduledWindow,
    scheduledWindows,
    scheduleIdOf,
    stopSchedule,
    SECONDS_PER_HOUR,
    claimEventTier,
    eventState,
    eventStatus,
    EventErrors,
    maxClaimSeconds,
    requireUpcoming,
    scheduleWindow,
    templateOf,
    type AlliancePoints,
    type Clock,
    type Colony,
    type ContentPack,
    type EventSchedule,
    type EventScope,
    type EventWindow,
    type Repositories,
    type ScheduleRequest,
    type UnitOfWork,
    type WindowRequest,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import {
    toColonyEventView,
    toEventScheduleView,
    toEventWindowView,
    type ColonyEventView,
    type EventScheduleView,
    type EventView,
    type EventWindowView,
} from "./event-view.js";

/** How far ahead the event lists show a schedule's upcoming windows. */
const SCHEDULE_LOOKAHEAD_SECONDS = 24 * SECONDS_PER_HOUR;

/** What a claim credited (resources up to the caps) and the event afterwards. */
export type EventClaimView = {
    resources: Record<string, number>;
    items: Record<string, number>;
    event: ColonyEventView;
};

/**
 * Timed events: the schedule (operators), and each colony's points, tiers and claims. Points are
 * counted when settles record facts; see core's recordFact.
 */
export class EventService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * Windows that are not closed, soonest start first, with their state now. A schedule's
     * upcoming windows are listed a day ahead.
     */
    listEvents(): Promise<EventView[]> {
        return this.unitOfWork.run(async (repositories) => {
            const now = this.clock.now();

            return (await this.openWindows(repositories, now)).map((window) => ({
                ...toEventWindowView(window),
                state: eventState(this.pack, window, now),
                claimEndsAt: claimEndsAt(templateOf(this.pack, window)!, window).toISOString(),
            }));
        });
    }

    /** Read-only: the colony's standing in every window that is not closed. Throws `NOT_FOUND`. */
    getColonyEvents(accountId: string, colonyId: string): Promise<ColonyEventView[]> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findById(colonyId),
                accountId
            );
            const now = this.clock.now();
            const settled = await settleColony(this.pack, repositories, colony, now);
            const others = await this.othersInAlliance(repositories, settled, now);

            return (await this.openWindows(repositories, now)).map((window) =>
                toColonyEventView(eventStatus(this.pack, settled, window, now, others))
            );
        });
    }

    /**
     * Claims one reached tier, personal or the colony's copy of an alliance tier. Throws
     * `NOT_FOUND` for an unowned colony, `UNKNOWN_EVENT` for an unknown window, and what
     * claimEventTier throws.
     */
    claimTier(
        accountId: string,
        colonyId: string,
        eventId: string,
        tier: number,
        scope: EventScope = "personal"
    ): Promise<EventClaimView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const window = await this.getWindow(repositories, eventId);
            const now = this.clock.now();

            const settled = await settleColony(this.pack, repositories, colony, now);
            const others = await this.othersInAlliance(repositories, settled, now);
            const credit = claimEventTier(this.pack, settled, window, tier, now, { scope, others });
            await repositories.colonies.update(credit.colony);

            return {
                resources: credit.resources,
                items: credit.items,
                event: toColonyEventView(
                    eventStatus(this.pack, credit.colony, window, now, others)
                ),
            };
        });
    }

    /** Schedules a window. Throws what scheduleWindow throws. */
    createWindow(request: WindowRequest): Promise<EventWindowView> {
        return this.unitOfWork.run(async (repositories) => {
            const window = scheduleWindow(this.pack, randomUUID(), request, this.clock.now());
            await repositories.events.insertWindow(window);

            return toEventWindowView(window);
        });
    }

    /** Every scheduled window, soonest start first. */
    listWindows(): Promise<EventWindowView[]> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.events.windows()).map(toEventWindowView)
        );
    }

    /** Throws `UNKNOWN_EVENT` for an unknown window and `EVENT_STARTED` once it has started. */
    deleteWindow(id: string): Promise<void> {
        return this.unitOfWork.run(async (repositories) => {
            const window = await this.getWindow(repositories, id);
            requireUpcoming(window, this.clock.now());

            await repositories.events.deleteWindow(window.id);
        });
    }

    /** Schedules recurring windows. Throws what createSchedule throws. */
    createSchedule(request: ScheduleRequest): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = createSchedule(this.pack, randomUUID(), request, this.clock.now());
            await repositories.events.insertSchedule(schedule);

            return toEventScheduleView(schedule);
        });
    }

    /** Every schedule, earliest anchor first. */
    listSchedules(): Promise<EventScheduleView[]> {
        return this.unitOfWork.run(async (repositories) =>
            (await repositories.events.schedules()).map(toEventScheduleView)
        );
    }

    /**
     * Ends a schedule now: windows that started still run. Throws `UNKNOWN_EVENT` for an unknown
     * schedule.
     */
    stopSchedule(id: string): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.getSchedule(repositories, id);
            const stopped = stopSchedule(schedule, this.clock.now());

            await repositories.events.updateSchedule(stopped);

            return toEventScheduleView(stopped);
        });
    }

    /** Throws `UNKNOWN_EVENT` for an unknown schedule and `EVENT_STARTED` once it has started. */
    deleteSchedule(id: string): Promise<void> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.getSchedule(repositories, id);
            requireUpcoming({ startsAt: schedule.anchorAt }, this.clock.now());

            await repositories.events.deleteSchedule(schedule.id);
        });
    }

    /**
     * Other colonies' points for the colony's alliance now, in windows that are not closed. They
     * count only what those colonies have settled.
     */
    private othersInAlliance(
        repositories: Repositories,
        colony: Colony,
        now: Date
    ): Promise<AlliancePoints[]> {
        const allianceId = allianceAt(colony.memberships, colony.id, now);
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));

        return allianceId === null
            ? Promise.resolve([])
            : repositories.events.alliancePoints([allianceId], endedSince, colony.id);
    }

    private async getSchedule(repositories: Repositories, id: string): Promise<EventSchedule> {
        const schedule = await repositories.events.findSchedule(id);
        if (!schedule) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return schedule;
    }

    /** A one-off window by id, or a schedule's window by `<scheduleId>:<startsAt>`. */
    private async getWindow(repositories: Repositories, id: string): Promise<EventWindow> {
        const scheduleId = scheduleIdOf(id);
        const schedule = scheduleId ? await repositories.events.findSchedule(scheduleId) : null;
        const window = scheduleId
            ? schedule && findScheduledWindow(this.pack, schedule, id)
            : await repositories.events.findWindow(id);
        if (!window) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return window;
    }

    private async openWindows(repositories: Repositories, now: Date): Promise<EventWindow[]> {
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));
        const lookahead = addSeconds(now, SCHEDULE_LOOKAHEAD_SECONDS);
        const scheduled = (await repositories.events.schedules()).flatMap((schedule) =>
            scheduledWindows(this.pack, schedule, endedSince, lookahead)
        );
        const windows = [
            ...(await repositories.events.windowsEndingAfter(endedSince)),
            ...scheduled,
        ];

        return windows
            .filter((window) => eventState(this.pack, window, now) !== "closed")
            .toSorted(
                (left, right) =>
                    left.startsAt.getTime() - right.startsAt.getTime() ||
                    left.id.localeCompare(right.id)
            );
    }
}
