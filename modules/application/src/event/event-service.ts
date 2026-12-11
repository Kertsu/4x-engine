import { randomUUID } from "node:crypto";

import {
    addSeconds,
    claimEndsAt,
    claimEventTier,
    eventState,
    eventStatus,
    EventErrors,
    maxClaimSeconds,
    requireUpcoming,
    scheduleWindow,
    templateOf,
    type Clock,
    type ContentPack,
    type EventWindow,
    type Repositories,
    type UnitOfWork,
    type WindowRequest,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import {
    toColonyEventView,
    toEventWindowView,
    type ColonyEventView,
    type EventView,
    type EventWindowView,
} from "./event-view.js";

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

    /** Windows that are not closed, soonest start first, with their state now. */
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

            return (await this.openWindows(repositories, now)).map((window) =>
                toColonyEventView(eventStatus(this.pack, settled, window, now))
            );
        });
    }

    /**
     * Claims one reached tier. Throws `NOT_FOUND` for an unowned colony, `UNKNOWN_EVENT` for an
     * unknown window, and what claimEventTier throws.
     */
    claimTier(
        accountId: string,
        colonyId: string,
        eventId: string,
        tier: number
    ): Promise<EventClaimView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const window = await this.getWindow(repositories, eventId);
            const now = this.clock.now();

            const settled = await settleColony(this.pack, repositories, colony, now);
            const credit = claimEventTier(this.pack, settled, window, tier, now);
            await repositories.colonies.update(credit.colony);

            return {
                resources: credit.resources,
                items: credit.items,
                event: toColonyEventView(eventStatus(this.pack, credit.colony, window, now)),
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

    private async getWindow(repositories: Repositories, id: string): Promise<EventWindow> {
        const window = await repositories.events.findWindow(id);
        if (!window) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return window;
    }

    private async openWindows(repositories: Repositories, now: Date): Promise<EventWindow[]> {
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));
        const windows = await repositories.events.windowsEndingAfter(endedSince);

        return windows.filter((window) => eventState(this.pack, window, now) !== "closed");
    }
}
