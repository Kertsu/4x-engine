import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    addSeconds,
    allianceAt,
    claimEndsAt,
    chooseSlotTemplate,
    createSchedule,
    findScheduledWindow,
    historyEndsAt,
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
    lastRewardedRank,
    rankRewardOf,
    rewardRanking,
    type EventResult,
    type WorldBoard,
    type RankedStanding,
    type RankingCursor,
    maxClaimSeconds,
    MS_PER_DAY,
    requireUpcoming,
    scheduleWindow,
    templateOf,
    type AlliancePoints,
    type Clock,
    type Base,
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

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import {
    toBaseEventView,
    toEventScheduleView,
    toEventWindowView,
    type BaseEventView,
    type EventScheduleView,
    type EventView,
    type EventWindowView,
} from "./event-view.js";

/** How far ahead the event lists show a schedule's upcoming windows. */
const SCHEDULE_LOOKAHEAD_SECONDS = 24 * SECONDS_PER_HOUR;

/**
 * How long after a window ends maintenance still finalises it when nobody scored in it. One with
 * points is finalised at any age.
 */
export const FINALIZE_LOOKBACK_SECONDS = 7 * 24 * SECONDS_PER_HOUR;

const LEADERBOARD_PAGE_SIZE = 50;

/** How long leaderboards can be read after their window could be finalised, unless configured. */
export const DEFAULT_EVENT_HISTORY_MS = 30 * MS_PER_DAY;

/**
 * Which page of a leaderboard to read: the one after `after`, or the first. `baseId` is the
 * caller's base whose entry is `me`, as an account may have one in each world.
 */
export type LeaderboardRequest = { scope: EventScope; after?: RankingCursor; baseId?: string };

/**
 * A page of a window's leaderboard in one scope: ranked base, alliance or world ids and points.
 * Provisional (`final: false`) until the window is finalised.
 */
export type LeaderboardView = {
    eventId: string;
    scope: EventScope;
    final: boolean;
    finalizedAt: string | null;
    entries: Array<RankedStanding>;
    /** The cursor of the next page, or null on the last one; see toRankingCursor. */
    next: string | null;
    /**
     * The entry of the caller's base, or of its alliance or world now, wherever it ranks. Null
     * without one, or without points.
     */
    me: RankedStanding | null;
};

/** What a claim credited (resources up to the caps) and the event afterwards. */
export type EventClaimView = {
    resources: Record<string, number>;
    items: Record<string, number>;
    event: BaseEventView;
};

/**
 * Timed events: the schedule (operators), and each base's points, tiers and claims. Points are
 * counted when settles record facts; see core's recordFact.
 */
export class EventService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions,
        private readonly historyMs: number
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

    /** Read-only: the base's standing in every window that is not closed. Throws `NOT_FOUND`. */
    getBaseEvents(accountId: string, baseId: string): Promise<Array<BaseEventView>> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            // Before the alliance's points: a window finalised in between then still has them.
            const windows = await this.openWindows(repositories, now);
            const others = await this.othersInAlliance(repositories, settled, now);

            return windows.map((window) =>
                toBaseEventView(eventStatus(this.pack, settled, window, now, others))
            );
        });
    }

    /**
     * Claims one reached tier, personal or the base's copy of an alliance tier. Throws
     * `NOT_FOUND` for an unowned base, `UNKNOWN_EVENT` for an unknown window, and what
     * claimEventTier throws.
     */
    claimTier(
        accountId: string,
        baseId: string,
        eventId: string,
        tier: number,
        scope: TierScope = "personal"
    ): Promise<EventClaimView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const base = requireOwnedBase(
                await repositories.bases.findByIdForUpdate(baseId),
                accountId
            );
            const window = await this.getWindow(repositories, eventId);
            const now = this.clock.now();

            const settled = await settleBase(this.pack, repositories, base, now);
            const others = await this.othersInAlliance(repositories, settled, now);
            const credit = claimEventTier(this.pack, settled, window, tier, now, { scope, others });
            await repositories.bases.update(credit.base);

            return {
                resources: credit.resources,
                items: credit.items,
                event: toBaseEventView(eventStatus(this.pack, credit.base, window, now, others)),
            };
        });
    }

    /**
     * A page of the window's leaderboard. Once the window can be finalised (`settleSeconds` after
     * it ends), finalises it if nothing has yet and reads the frozen ranking; before that, the
     * live ranking of what bases have saved.
     *
     * An entry keeps its place in the order while its points stay the same, so a client that
     * follows `next` gets each such entry exactly once, even while others score or the window is
     * finalised. One that scores meanwhile can move to a page the client already has. Ranks are
     * those at each read.
     *
     * Throws `UNKNOWN_EVENT` for an unknown window, and for one past the event history
     * (historyEndsAt), which it never finalises; `NOT_FOUND` for a `baseId` the account doesn't
     * own.
     */
    async leaderboard(
        accountId: string,
        eventId: string,
        { scope, after, baseId }: LeaderboardRequest
    ): Promise<LeaderboardView> {
        const { window, result } = await this.unitOfWork.run((repositories) =>
            this.getReadableWindow(repositories, eventId)
        );
        if (!result && isFinalizable(this.pack, window, this.clock.now())) {
            await this.finalizeWindow(window);
        }

        return this.unitOfWork.run(async (repositories) => {
            const { result: saved } = await this.getReadableWindow(repositories, eventId);
            const { entries, own } = await repositories.events.ranking({
                windowId: eventId,
                scope,
                final: saved !== null,
                after,
                // One more, to know whether another page follows.
                limit: LEADERBOARD_PAGE_SIZE + 1,
                ownId: baseId ? await rankedIdOf(repositories, accountId, baseId, scope) : null,
            });
            const page = entries.slice(0, LEADERBOARD_PAGE_SIZE);

            return {
                eventId,
                scope,
                final: saved !== null,
                finalizedAt: saved?.finalizedAt.toISOString() ?? null,
                entries: page.map(({ rank, id, points }) => ({ rank, id, points })),
                next: entries.length > page.length ? toRankingCursor(page.at(-1)!) : null,
                me: own,
            };
        });
    }

    /**
     * The window's whole world ranking, for a match, after finalising the window if it is due.
     * Unlike a leaderboard it has no end: the worlds' points of a match's windows are kept.
     */
    async worldBoard(window: EventWindow): Promise<WorldBoard> {
        if (isFinalizable(this.pack, window, this.clock.now())) {
            await this.finalizeWindow(window);
        }

        return this.unitOfWork.run(async ({ events }) => {
            const final = (await events.findResult(window.id)) !== null;
            const { entries } = await events.ranking({
                windowId: window.id,
                scope: "world",
                final,
            });

            return { final, entries };
        });
    }

    /**
     * Maintenance: finalises every window that could be finalised and has not been, if it has
     * rank rewards and ended within FINALIZE_LOOKBACK_SECONDS, or if bases have points in it and
     * its claim period ended `marginMs` ago, so cleanup can delete those. Returns how many it
     * finalised. Safe to run at any time and from several servers. Throws the reason of `signal`
     * before the next transaction once that is aborted.
     */
    async finalizeDueWindows(marginMs: number, signal?: AbortSignal): Promise<number> {
        signal?.throwIfAborted();
        const now = this.clock.now();
        const due = await this.unitOfWork.runLong(async (repositories) => {
            const windows = [
                ...(await this.recentRewardedWindows(repositories, now)),
                ...(await this.unfinalizedWindows(repositories, addMilliseconds(now, -marginMs))),
            ].filter((window) => isFinalizable(this.pack, window, now));
            const byId = new Map(windows.map((window) => [window.id, window]));
            for (const id of await repositories.events.finalizedWindowIds([...byId.keys()])) {
                byId.delete(id);
            }

            return [...byId.values()];
        });

        let finalizedCount = 0;
        for (const window of due) {
            finalizedCount += (await this.finalizeWindow(window, signal)) ? 1 : 0;
        }

        return finalizedCount;
    }

    /** Windows with rank rewards that ended within FINALIZE_LOOKBACK_SECONDS. */
    private async recentRewardedWindows(
        repositories: Repositories,
        now: Date
    ): Promise<Array<EventWindow>> {
        const since = addSeconds(now, -FINALIZE_LOOKBACK_SECONDS);

        return (await this.windowsBetween(repositories, since, now)).filter((window) => {
            const template = templateOf(this.pack, window);
            return template !== undefined && hasRankRewards(template);
        });
    }

    /** Windows with points and no result whose claim period ended before `before`. */
    private async unfinalizedWindows(
        repositories: Repositories,
        before: Date
    ): Promise<Array<EventWindow>> {
        const ids = await repositories.events.unfinalizedWindowIds();

        return [...(await this.windowsIn(repositories, ids)).values()].filter((window) => {
            const template = templateOf(this.pack, window);
            return template !== undefined && claimEndsAt(template, window) < before;
        });
    }

    /**
     * Finalises a window once: settles every base whose work may still score in it, freezes
     * every ranking and pays the rank rewards. Returns whether this call did: of several
     * concurrent calls (on any server), only the one that saves the result pays. Runs under the
     * longer transaction limit, also when a leaderboard read starts it.
     */
    private async finalizeWindow(window: EventWindow, signal?: AbortSignal): Promise<boolean> {
        signal?.throwIfAborted();
        const existing = await this.unitOfWork.run((repositories) =>
            repositories.events.findResult(window.id)
        );
        if (existing) {
            return false;
        }

        await this.settleUnsettled(window.endsAt, signal);
        signal?.throwIfAborted();

        return this.unitOfWork.runLong(async (repositories) => {
            const now = this.clock.now();
            const finalized = await repositories.events.finalize(
                { ...window, claimEndsAt: claimEndsAt(templateOf(this.pack, window)!, window) },
                now
            );
            if (finalized) {
                await this.payRankRewards(repositories, window, now);
            }

            return finalized;
        });
    }

    /**
     * Settles and saves every base last settled before `endsAt` with work that may land by
     * then, as its player's next request would, so its facts are counted before the ranking is
     * frozen. Each base in its own transaction, as pruning does.
     */
    private async settleUnsettled(endsAt: Date, signal?: AbortSignal) {
        const baseIds = await this.unitOfWork.runLong((repositories) =>
            repositories.bases.unsettledIds(endsAt)
        );

        for (const baseId of baseIds) {
            signal?.throwIfAborted();
            await this.unitOfWork.runLong(async (repositories) => {
                const base = await repositories.bases.findByIdForUpdate(baseId);
                if (base) {
                    await repositories.bases.update(
                        await settleBase(this.pack, repositories, base, this.clock.now())
                    );
                }
            });
        }
    }

    /**
     * Pays each ranked base its personal rank reward, and each member of a ranked alliance (at
     * the window's end) the alliance's, settling each base first. Bases are locked in id
     * order.
     */
    private async payRankRewards(
        repositories: Repositories,
        window: EventWindow,
        finalizedAt: Date
    ) {
        const { rankRewards } = templateOf(this.pack, window)!;
        const paidIn = async (scope: TierScope): Promise<Array<RankedStanding>> => {
            const ranges = rankRewards[scope];
            const { entries } = await repositories.events.ranking({
                windowId: window.id,
                scope,
                final: true,
                limit: lastRewardedRank(ranges),
            });

            return entries.filter((standing) => rankRewardOf(ranges, standing.rank) !== null);
        };
        const personal = new Map(
            (await paidIn("personal")).map((standing) => [standing.id, standing])
        );
        const alliances = await paidIn("alliance");
        const members = await repositories.alliances.membersAt(
            alliances.map((alliance) => alliance.id),
            window.endsAt
        );
        const allianceOf = new Map(
            members.map((member) => [
                member.baseId,
                alliances.find((alliance) => alliance.id === member.allianceId)!,
            ])
        );

        const baseIds = [...new Set([...personal.keys(), ...allianceOf.keys()])];
        await repositories.bases.lockByIds(baseIds);
        for (const baseId of baseIds) {
            const base = await repositories.bases.findById(baseId);
            if (!base) {
                continue;
            }

            const settled = await settleBase(this.pack, repositories, base, finalizedAt);
            const placing = {
                personal: personal.get(baseId) ?? null,
                alliance: allianceOf.get(baseId) ?? null,
            };
            await repositories.bases.update(
                rewardRanking(this.pack, settled, window, placing, finalizedAt)
            );
        }
    }

    /**
     * The windows by id, in that order, for a match to count from now on. Throws `UNKNOWN_EVENT`
     * for an unknown window, and for one past the event history, whose points may be gone.
     */
    async getWindows(repositories: Repositories, ids: Array<string>): Promise<Array<EventWindow>> {
        const windows: Array<EventWindow> = [];
        for (const id of ids) {
            windows.push((await this.getReadableWindow(repositories, id)).window);
        }

        return windows;
    }

    /**
     * The windows by id, in that order, with null for one that doesn't exist (any more: deleted
     * while upcoming, or past the end of a stopped schedule).
     */
    findWindows(ids: Array<string>): Promise<Array<EventWindow | null>> {
        return this.unitOfWork.run(async (repositories) => {
            const windows = await this.windowsIn(repositories, ids);

            return ids.map((id) => windows.get(id) ?? null);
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
     * Other bases' points for the base's alliance now, in windows that are not closed. They
     * count only what those bases have settled, until a window is finalised: its frozen totals
     * then.
     */
    private othersInAlliance(
        repositories: Repositories,
        base: Base,
        now: Date
    ): Promise<Array<AlliancePoints>> {
        const allianceId = allianceAt(base.memberships, base.id, now);

        return allianceId === null
            ? Promise.resolve([])
            : repositories.events.alliancePoints({
                  allianceIds: [allianceId],
                  endedSince: addSeconds(now, -maxClaimSeconds(this.pack)),
                  claimableSince: now,
                  exceptBaseId: base.id,
              });
    }

    private async getSchedule(repositories: Repositories, id: string): Promise<EventSchedule> {
        const schedule = await repositories.events.findSchedule(id);
        if (!schedule) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return schedule;
    }

    /** Throws `UNKNOWN_EVENT` for an unknown window. */
    private async getWindow(repositories: Repositories, id: string): Promise<EventWindow> {
        const window = (await this.windowsIn(repositories, [id])).get(id);
        if (!window) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return window;
    }

    /**
     * The window and its result, null before it is finalised. Throws `UNKNOWN_EVENT` for an
     * unknown window, and for one past the event history: from then on its rows may be gone. A
     * longer history doesn't bring back one whose leaderboards were already closed.
     */
    private async getReadableWindow(
        repositories: Repositories,
        id: string
    ): Promise<{ window: EventWindow; result: EventResult | null }> {
        const result = await repositories.events.findResult(id);
        const window = result?.window ?? (await this.getWindow(repositories, id));
        const isClosed =
            result?.hasRankings === false ||
            this.clock.now() >= historyEndsAt(this.pack, window, this.historyMs);
        if (isClosed) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return { window, result };
    }

    /**
     * The windows among `ids` that exist, by id: a one-off window's, or a schedule's as
     * `<scheduleId>:<startsAt>`. One with fixed times (see core's SavedWindows) has those.
     */
    private async windowsIn(
        { events }: Repositories,
        ids: Array<string>
    ): Promise<Map<string, EventWindow>> {
        const windows = [...(await events.savedWindows(ids))];
        const saved = new Set(windows.map((window) => window.id));
        const others = ids.filter((id) => !saved.has(id));
        windows.push(
            ...(await events.windowsByIds(others.filter((id) => scheduleIdOf(id) === null)))
        );
        for (const id of others) {
            const scheduleId = scheduleIdOf(id);
            const schedule = scheduleId && (await events.findSchedule(scheduleId));
            const window = schedule && findScheduledWindow(this.pack, schedule, id);
            if (window) {
                windows.push(window);
            }
        }

        return new Map(windows.map((window) => [window.id, window]));
    }

    /** Windows that end after `from` and, if a schedule's, start by `to`, with fixed times. */
    private async windowsBetween(
        { events }: Repositories,
        from: Date,
        to: Date
    ): Promise<Array<EventWindow>> {
        const windows = [
            ...(await events.windowsEndingAfter(from)),
            ...(await events.schedules()).flatMap((schedule) =>
                scheduledWindows(this.pack, schedule, from, to)
            ),
        ];
        const saved = new Map(
            (await events.savedWindows(windows.map((window) => window.id))).map((window) => [
                window.id,
                window,
            ])
        );

        return windows.map((window) => saved.get(window.id) ?? window);
    }

    private async openWindows(repositories: Repositories, now: Date): Promise<Array<EventWindow>> {
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));
        const lookahead = addSeconds(now, SCHEDULE_LOOKAHEAD_SECONDS);

        return (await this.windowsBetween(repositories, endedSince, lookahead))
            .filter((window) => eventState(this.pack, window, now) !== "closed")
            .toSorted(
                (left, right) =>
                    left.startsAt.getTime() - right.startsAt.getTime() ||
                    left.id.localeCompare(right.id)
            );
    }
}

/**
 * Whose entry on a leaderboard is the account's base's: its own, its alliance's now, or its home
 * world's. Throws `NOT_FOUND` for a base the account doesn't own.
 */
async function rankedIdOf(
    { bases, alliances }: Repositories,
    accountId: string,
    baseId: string,
    scope: EventScope
): Promise<string | null> {
    const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
    if (scope === "personal") {
        return base.id;
    }

    return scope === "alliance" ? alliances.allianceOf(base.id) : base.homeWorldId;
}

/** The text form of an entry's place: `<points>/<reachedAt ISO, or nothing>/<id>`. */
function toRankingCursor({ points, reachedAt, id }: RankingCursor): string {
    return `${points}/${reachedAt?.toISOString() ?? ""}/${id}`;
}
