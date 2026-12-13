import { randomUUID } from "node:crypto";

import {
    addSeconds,
    allianceAt,
    claimEndsAt,
    chooseSlotTemplate,
    createSchedule,
    findScheduledWindow,
    frozenAlliancePoints,
    scheduledWindows,
    scheduleIdOf,
    stopSchedule,
    SECONDS_PER_HOUR,
    claimEventTier,
    eventState,
    eventStatus,
    EventErrors,
    hasRankRewards,
    isFinalizable,
    rankRewardOf,
    rankStandings,
    rewardRanking,
    type EventResult,
    type RankedStanding,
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
    type TierScope,
    type EventWindow,
    type Repositories,
    type ScheduleRequest,
    type UnitOfWork,
    type WindowRequest,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony, settleSourcesOf } from "../colony/colony-settlement.js";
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

/**
 * How long after a window ends maintenance still finalises it. A leaderboard read finalises a
 * window at any age.
 */
export const FINALIZE_LOOKBACK_SECONDS = 7 * 24 * SECONDS_PER_HOUR;

/**
 * A window's leaderboard in one scope: ranked colony (or alliance) ids and points. Provisional
 * (`final: false`) until the window is finalised.
 */
export type LeaderboardView = {
    eventId: string;
    scope: EventScope;
    final: boolean;
    finalizedAt: string | null;
    entries: Array<RankedStanding>;
};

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
    listEvents(): Promise<Array<EventView>> {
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
    getColonyEvents(accountId: string, colonyId: string): Promise<Array<ColonyEventView>> {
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
        scope: TierScope = "personal"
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

    /**
     * The window's leaderboard in `scope`. Once the window can be finalised (`settleSeconds` after
     * it ends), finalises it if nothing has yet and returns the frozen result; before that, the
     * live ranking of what colonies have saved. Throws `UNKNOWN_EVENT` for an unknown window.
     */
    async leaderboard(eventId: string, scope: EventScope): Promise<LeaderboardView> {
        const window = await this.unitOfWork.run((repositories) =>
            this.getWindow(repositories, eventId)
        );

        if (isFinalizable(this.pack, window, this.clock.now())) {
            const { result } = await this.finalizeWindow(window);

            return {
                eventId,
                scope,
                final: true,
                finalizedAt: result.finalizedAt.toISOString(),
                entries: result[scope],
            };
        }

        const standings = await this.unitOfWork.run((repositories) =>
            repositories.events.standings(window.id)
        );

        return {
            eventId,
            scope,
            final: false,
            finalizedAt: null,
            entries: rankStandings(standings[scope]),
        };
    }

    /**
     * Maintenance: finalises every window with rank rewards that could be finalised (within
     * FINALIZE_LOOKBACK_SECONDS of its end) and has not been. Returns how many it finalised. Safe
     * to run at any time and from several servers; nothing depends on it running.
     */
    async finalizeDueWindows(): Promise<number> {
        const now = this.clock.now();
        const since = addSeconds(now, -FINALIZE_LOOKBACK_SECONDS);
        const due = await this.unitOfWork.run(async (repositories) => {
            const scheduled = (await repositories.events.schedules()).flatMap((schedule) =>
                scheduledWindows(this.pack, schedule, since, now)
            );
            const windows = [
                ...(await repositories.events.windowsEndingAfter(since)),
                ...scheduled,
            ].filter(
                (window) =>
                    isFinalizable(this.pack, window, now) &&
                    hasRankRewards(templateOf(this.pack, window)!)
            );
            const finalized = new Set(
                await repositories.events.finalizedWindowIds(windows.map((window) => window.id))
            );

            return windows.filter((window) => !finalized.has(window.id));
        });

        let finalizedCount = 0;
        for (const window of due) {
            finalizedCount += (await this.finalizeWindow(window)).finalized ? 1 : 0;
        }

        return finalizedCount;
    }

    /**
     * Finalises a window once: settles every colony whose work may still score in it, freezes
     * every ranking and pays the rank rewards. Of several concurrent calls (on any server), only
     * the one that saves the result pays; the rest return it.
     */
    private async finalizeWindow(
        window: EventWindow
    ): Promise<{ result: EventResult; finalized: boolean }> {
        const existing = await this.unitOfWork.run((repositories) =>
            repositories.events.findResult(window.id)
        );
        if (existing) {
            return { result: existing, finalized: false };
        }

        await this.settleUnsettled(window.endsAt);

        return this.unitOfWork.run(async (repositories) => {
            const now = this.clock.now();
            const standings = await repositories.events.standings(window.id);
            const result: EventResult = {
                windowId: window.id,
                finalizedAt: now,
                personal: rankStandings(standings.personal),
                alliance: rankStandings(standings.alliance),
                group: rankStandings(standings.group),
            };
            if (!(await repositories.events.insertResult(result))) {
                return {
                    result: (await repositories.events.findResult(window.id))!,
                    finalized: false,
                };
            }

            await this.payRankRewards(repositories, window, result);

            return { result, finalized: true };
        });
    }

    /**
     * Settles and saves every colony last settled before `endsAt` with work that may land by
     * then, as its player's next request would, so its facts are counted before the ranking is
     * frozen. Each colony in its own transaction, as pruning does.
     */
    private async settleUnsettled(endsAt: Date) {
        const colonyIds = await this.unitOfWork.run((repositories) =>
            repositories.colonies.unsettledIds(endsAt)
        );

        for (const colonyId of colonyIds) {
            await this.unitOfWork.run(async (repositories) => {
                const colony = await repositories.colonies.findByIdForUpdate(colonyId);
                if (colony) {
                    await repositories.colonies.update(
                        await settleColony(this.pack, repositories, colony, this.clock.now())
                    );
                }
            });
        }
    }

    /**
     * Pays each ranked colony its personal rank reward, and each member of a ranked alliance (at
     * the window's end) the alliance's, settling each colony first. Colonies are locked in id
     * order.
     */
    private async payRankRewards(
        repositories: Repositories,
        window: EventWindow,
        result: EventResult
    ) {
        const { rankRewards } = templateOf(this.pack, window)!;
        const paid = (ranges: typeof rankRewards.personal, standings: Array<RankedStanding>) =>
            standings.filter((standing) => rankRewardOf(ranges, standing.rank) !== null);
        const personal = new Map(
            paid(rankRewards.personal, result.personal).map((standing) => [standing.id, standing])
        );
        const alliances = paid(rankRewards.alliance, result.alliance);
        const members = await repositories.alliances.membersAt(
            alliances.map((alliance) => alliance.id),
            window.endsAt
        );
        const allianceOf = new Map(
            members.map((member) => [
                member.colonyId,
                alliances.find((alliance) => alliance.id === member.allianceId)!,
            ])
        );

        const colonyIds = [...new Set([...personal.keys(), ...allianceOf.keys()])];
        await repositories.colonies.lockByIds(colonyIds);
        for (const colonyId of colonyIds) {
            const colony = await repositories.colonies.findById(colonyId);
            if (!colony) {
                continue;
            }

            const settled = await settleColony(this.pack, repositories, colony, result.finalizedAt);
            const placing = {
                personal: personal.get(colonyId) ?? null,
                alliance: allianceOf.get(colonyId) ?? null,
            };
            await repositories.colonies.update(
                rewardRanking(this.pack, settled, window, placing, result.finalizedAt)
            );
        }
    }

    /** The windows by id, in that order. Throws `UNKNOWN_EVENT` for an unknown window. */
    async getWindows(ids: Array<string>): Promise<Array<EventWindow>> {
        const windows = await this.findWindows(ids);
        if (windows.includes(null)) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return windows.filter((window) => window !== null);
    }

    /**
     * The windows by id, in that order, with null for one that doesn't exist (any more: deleted
     * while upcoming, or past the end of a stopped schedule).
     */
    findWindows(ids: Array<string>): Promise<Array<EventWindow | null>> {
        return this.unitOfWork.run(async (repositories) => {
            const windows: Array<EventWindow | null> = [];
            for (const id of ids) {
                windows.push(await this.findWindow(repositories, id));
            }

            return windows;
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
    listWindows(): Promise<Array<EventWindowView>> {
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
    listSchedules(): Promise<Array<EventScheduleView>> {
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

    /**
     * Chooses the template the schedule's selective slot at `offsetSeconds` runs in every window
     * whose cutoff is still ahead. Throws `UNKNOWN_EVENT` for an unknown schedule, and what
     * chooseSlotTemplate throws.
     */
    chooseSlotTemplate(
        scheduleId: string,
        offsetSeconds: number,
        templateId: string
    ): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.getSchedule(repositories, scheduleId);
            const choice = chooseSlotTemplate(
                schedule,
                offsetSeconds,
                templateId,
                this.clock.now()
            );

            await repositories.events.insertChoice(schedule.id, choice);

            return toEventScheduleView({ ...schedule, choices: [...schedule.choices, choice] });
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
     * count only what those colonies have settled, until a window is finalised: its frozen totals
     * then.
     */
    private othersInAlliance(
        repositories: Repositories,
        colony: Colony,
        now: Date
    ): Promise<Array<AlliancePoints>> {
        const allianceId = allianceAt(colony.memberships, colony.id, now);
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));

        return allianceId === null
            ? Promise.resolve([])
            : frozenAlliancePoints(
                  settleSourcesOf(repositories),
                  [allianceId],
                  endedSince,
                  colony.id
              );
    }

    private async getSchedule(repositories: Repositories, id: string): Promise<EventSchedule> {
        const schedule = await repositories.events.findSchedule(id);
        if (!schedule) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return schedule;
    }

    /** Throws `UNKNOWN_EVENT` for an unknown window; see findWindow. */
    private async getWindow(repositories: Repositories, id: string): Promise<EventWindow> {
        const window = await this.findWindow(repositories, id);
        if (!window) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return window;
    }

    /** A one-off window by id, or a schedule's window by `<scheduleId>:<startsAt>`; else null. */
    private async findWindow(repositories: Repositories, id: string): Promise<EventWindow | null> {
        const scheduleId = scheduleIdOf(id);
        if (!scheduleId) {
            return repositories.events.findWindow(id);
        }

        const schedule = await repositories.events.findSchedule(scheduleId);

        return schedule && findScheduledWindow(this.pack, schedule, id);
    }

    private async openWindows(repositories: Repositories, now: Date): Promise<Array<EventWindow>> {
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
