import { randomUUID } from "node:crypto";

import {
    addSeconds,
    allianceAt,
    claimEndsAt,
    chooseSlotTemplate,
    createSchedule,
    historyEndsAt,
    isForWorld,
    isRetired,
    requireNotRetired,
    scheduledWindows,
    stopSchedule,
    SECONDS_PER_HOUR,
    claimEventTier,
    eventState,
    eventStatus,
    EventErrors,
    type EventResult,
    type WorldBoard,
    type RankedStanding,
    type RankingCursor,
    type RankingKey,
    maxClaimSeconds,
    MS_PER_DAY,
    requireUpcoming,
    scheduleWindow,
    templateOf,
    windowRuns,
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
import { recordAdminWrite } from "../admin/admin-audit.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { LEADERBOARD_READ_LIMIT, toLeaderboardPage } from "../shared/leaderboard-page.js";
import { getWorld, requireWorlds } from "../world/get-world.js";
import {
    toBaseEventView,
    toEventScheduleView,
    toEventWindowView,
    type BaseEventView,
    type EventScheduleView,
    type EventView,
    type EventWindowView,
} from "./event-view.js";
import { windowsIn } from "./event-windows.js";

/** How far ahead the event lists show a schedule's upcoming windows. */
const SCHEDULE_LOOKAHEAD_SECONDS = 24 * SECONDS_PER_HOUR;

/** How long leaderboards can be read after their window is due to freeze, unless configured. */
export const DEFAULT_EVENT_HISTORY_MS = 30 * MS_PER_DAY;

/**
 * Which page of a leaderboard to read: the one after `after`, or the first. The key's `worldId` is
 * any world, not only one the account plays in. `baseId` is the caller's base whose entry is `me`,
 * as an account may have one in each world.
 */
export type LeaderboardRequest = RankingKey & { after?: RankingCursor; baseId?: string };

/**
 * A page of a window's leaderboard: the ids and points of a world's bases or alliances, or of all
 * worlds, as ranked. Provisional (`final: false`) until the window's rankings are frozen.
 */
export type LeaderboardView = {
    eventId: string;
    scope: EventScope;
    final: boolean;
    finalizedAt: string | null;
    entries: Array<RankedStanding>;
    /** The cursor of the next page, or null on the last one; see toLeaderboardPage. */
    next: string | null;
    /**
     * The entry of the caller's base, or of its alliance or world now, wherever it ranks. Null
     * without one, without points, or in the list of a world that isn't the base's home.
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
 * counted when settles record facts; see core's recordFact. What an operator changes takes the
 * operator's name first, and is recorded with it.
 */
export class EventService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly heavyReads: UnitOfWork,
        private readonly actions: PlayerActions,
        private readonly historyMs: number
    ) {}

    /**
     * Windows that are not closed, soonest start first, with their state now: those for `worldId`,
     * any world, or of every world without it. A schedule's upcoming windows are listed a day
     * ahead. Throws `UNKNOWN_WORLD` for a world that doesn't exist.
     */
    listEvents(worldId?: string): Promise<Array<EventView>> {
        return this.unitOfWork.run(async (repositories) => {
            const world = worldId === undefined ? null : await getWorld(repositories, worldId);
            const now = this.clock.now();

            return (await this.openWindows(repositories, now, world?.id)).map((window) => {
                const template = templateOf(this.pack, window)!;
                return {
                    ...toEventWindowView(window),
                    state: eventState(this.pack, window, now),
                    claimEndsAt: claimEndsAt(template, window).toISOString(),
                    ...(isRetired(template) && { retired: true as const }),
                };
            });
        });
    }

    /**
     * Read-only: the base's standing in every window for its home world that is not closed. Throws
     * `NOT_FOUND`.
     */
    getBaseEvents(accountId: string, baseId: string): Promise<Array<BaseEventView>> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            // Before the alliance's points: a window finalised in between then still has them.
            const windows = await this.openWindows(repositories, now, base.homeWorldId);
            const others = await this.othersInAlliance(repositories, settled, now);

            return windows.map((window) =>
                toBaseEventView(eventStatus(this.pack, settled, window, now, others))
            );
        });
    }

    /**
     * Claims one reached tier, personal or the base's copy of an alliance tier. Throws
     * `NOT_FOUND` for an unowned base, `UNKNOWN_EVENT` for an unknown window, also one that isn't
     * for the base's home world, and what claimEventTier throws.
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
     * A page of the window's leaderboard: the frozen ranking once the freeze has saved it (see
     * EventFreezeService), the live one of what bases have saved before. Reading freezes nothing,
     * so it stays live and provisional past `endsAt + settleSeconds` until the freeze comes.
     *
     * An entry keeps its place in the order while its points stay the same, so a client that
     * follows `next` gets each such entry exactly once, even while others score or the window
     * freezes. One that scores meanwhile can move to a page the client already has. Ranks are
     * those at each read.
     *
     * Throws `UNKNOWN_EVENT` for an unknown window, for one past the event history (historyEndsAt),
     * and for a world the window isn't for, where it doesn't exist either; `UNKNOWN_WORLD` for a
     * world that doesn't exist; `NOT_FOUND` for a `baseId` the account doesn't own.
     */
    leaderboard(
        accountId: string,
        eventId: string,
        { after, baseId, ...ranking }: LeaderboardRequest
    ): Promise<LeaderboardView> {
        return this.heavyReads.run(async (repositories) => {
            const { window, result } = await this.getReadableWindow(repositories, eventId);
            const key: RankingKey =
                ranking.scope === "world"
                    ? ranking
                    : {
                          scope: ranking.scope,
                          worldId: (await getWorld(repositories, ranking.worldId)).id,
                      };
            if (key.scope !== "world" && !isForWorld(window, key.worldId)) {
                throw EventErrors.UNKNOWN_EVENT();
            }
            const { entries, own } = await repositories.events.ranking({
                ...key,
                window,
                final: result !== null,
                after,
                limit: LEADERBOARD_READ_LIMIT,
                ownId: baseId ? await rankedIdOf(repositories, accountId, baseId, key.scope) : null,
            });
            const { page, next } = toLeaderboardPage(entries);

            return {
                eventId,
                scope: key.scope,
                final: result !== null,
                finalizedAt: result?.finalizedAt.toISOString() ?? null,
                entries: page.map(({ rank, id, points }) => ({ rank, id, points })),
                next,
                me: own,
            };
        });
    }

    /**
     * The window's whole world ranking, for a match: frozen once the freeze has saved it, live
     * before. Unlike a leaderboard it has no end: the worlds' points of a match's windows are
     * kept. Read on `reads`.
     */
    worldBoard(window: EventWindow, reads: UnitOfWork): Promise<WorldBoard> {
        return reads.run(async ({ events }) => {
            const final = (await events.findResult(window.id)) !== null;
            const { entries } = await events.ranking({
                window,
                scope: "world",
                final,
            });

            return { final, entries };
        });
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
            const windows = await windowsIn(this.pack, repositories, ids);

            return ids.map((id) => windows.get(id) ?? null);
        });
    }

    /**
     * Schedules a window. Throws what scheduleWindow throws, and `UNKNOWN_WORLD` when it is for a
     * world that doesn't exist.
     */
    createWindow(actor: string, request: WindowRequest): Promise<EventWindowView> {
        return this.unitOfWork.run(async (repositories) => {
            const window = scheduleWindow(this.pack, randomUUID(), request, this.clock.now());
            await requireWorlds(repositories, window.worldIds ?? []);
            await repositories.events.insertWindow(window);
            await recordAdminWrite(repositories, {
                at: window.createdAt,
                actor,
                action: "event.window.create",
                targetId: window.id,
                details: windowDetails(window),
            });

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
    deleteWindow(actor: string, id: string): Promise<void> {
        return this.unitOfWork.run(async (repositories) => {
            const window = await this.getWindow(repositories, id);
            const now = this.clock.now();
            requireUpcoming(window, now);

            if (!(await repositories.events.deleteWindow(window.id))) {
                // Another call deleted it meanwhile, and has recorded it.
                throw EventErrors.UNKNOWN_EVENT();
            }
            await recordAdminWrite(repositories, {
                at: now,
                actor,
                action: "event.window.delete",
                targetId: window.id,
                details: { before: windowDetails(window) },
            });
        });
    }

    /**
     * Schedules recurring windows. Throws what createSchedule throws, and `UNKNOWN_WORLD` when they
     * are for a world that doesn't exist.
     */
    createSchedule(actor: string, request: ScheduleRequest): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = createSchedule(this.pack, randomUUID(), request, this.clock.now());
            await requireWorlds(repositories, schedule.worldIds ?? []);
            await repositories.events.insertSchedule(schedule);
            await recordAdminWrite(repositories, {
                at: schedule.createdAt,
                actor,
                action: "event.schedule.create",
                targetId: schedule.id,
                details: scheduleDetails(schedule),
            });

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
     * Ends a schedule now: windows that started still run. One that has ended already stays as it
     * is, and nothing is recorded. Throws `UNKNOWN_EVENT` for an unknown schedule.
     */
    stopSchedule(actor: string, id: string): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.lockSchedule(repositories, id);
            const now = this.clock.now();
            const stopped = stopSchedule(schedule, now);
            const { untilAt } = toEventScheduleView(schedule);
            const view = toEventScheduleView(stopped);
            if (view.untilAt === untilAt) {
                return view;
            }

            await repositories.events.updateSchedule(stopped);
            await recordAdminWrite(repositories, {
                at: now,
                actor,
                action: "event.schedule.stop",
                targetId: schedule.id,
                details: { before: { untilAt }, after: { untilAt: view.untilAt } },
            });

            return view;
        });
    }

    /**
     * Chooses the template the schedule's selective slot at `offsetSeconds` runs in every window
     * whose cutoff is still ahead. Throws `UNKNOWN_EVENT` for an unknown schedule, `RETIRED` for a
     * retired template, and what chooseSlotTemplate throws.
     */
    chooseSlotTemplate(
        actor: string,
        scheduleId: string,
        offsetSeconds: number,
        templateId: string
    ): Promise<EventScheduleView> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.lockSchedule(repositories, scheduleId);
            requireNotRetired(
                "event",
                this.pack.events.find((template) => template.id === templateId)
            );
            const choice = chooseSlotTemplate(
                schedule,
                offsetSeconds,
                templateId,
                this.clock.now()
            );

            await repositories.events.insertChoice(schedule.id, choice);
            await recordAdminWrite(repositories, {
                at: choice.chosenAt,
                actor,
                action: "event.schedule.choose",
                targetId: schedule.id,
                details: {
                    offsetSeconds,
                    before: { templateId: lastChoiceOf(schedule, offsetSeconds) },
                    after: { templateId },
                },
            });

            return toEventScheduleView({ ...schedule, choices: [...schedule.choices, choice] });
        });
    }

    /** Throws `UNKNOWN_EVENT` for an unknown schedule and `EVENT_STARTED` once it has started. */
    deleteSchedule(actor: string, id: string): Promise<void> {
        return this.unitOfWork.run(async (repositories) => {
            const schedule = await this.lockSchedule(repositories, id);
            const now = this.clock.now();
            requireUpcoming({ startsAt: schedule.anchorAt }, now);

            await repositories.events.deleteSchedule(schedule.id);
            await recordAdminWrite(repositories, {
                at: now,
                actor,
                action: "event.schedule.delete",
                targetId: schedule.id,
                details: { before: scheduleDetails(schedule) },
            });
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

    /** The schedule, locked for a change. Throws `UNKNOWN_EVENT` for an unknown one. */
    private async lockSchedule(repositories: Repositories, id: string): Promise<EventSchedule> {
        const schedule = await repositories.events.findScheduleForUpdate(id);
        if (!schedule) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return schedule;
    }

    /** Throws `UNKNOWN_EVENT` for an unknown window. */
    private async getWindow(repositories: Repositories, id: string): Promise<EventWindow> {
        const window = (await windowsIn(this.pack, repositories, [id])).get(id);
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
            !windowRuns(this.pack, window) ||
            result?.hasRankings === false ||
            this.clock.now() >= historyEndsAt(this.pack, window, this.historyMs);
        if (isClosed) {
            throw EventErrors.UNKNOWN_EVENT();
        }

        return { window, result };
    }

    /**
     * Windows that end after `from` and, if a schedule's, start by `to`, with fixed times: those
     * for `worldId`, or of every world without it.
     */
    private async windowsBetween(
        { events }: Repositories,
        from: Date,
        to: Date,
        worldId?: string
    ): Promise<Array<EventWindow>> {
        const windows = [
            ...(await events.windowsEndingAfter(from, worldId)),
            ...(await events.schedules(worldId)).flatMap((schedule) =>
                scheduledWindows(this.pack, schedule, from, to)
            ),
        ];
        const saved = new Map(
            (await events.savedWindows(windows.map((window) => window.id))).map((window) => [
                window.id,
                window,
            ])
        );

        return windows
            .filter((window) => windowRuns(this.pack, window))
            .map((window) => saved.get(window.id) ?? window);
    }

    private async openWindows(
        repositories: Repositories,
        now: Date,
        worldId?: string
    ): Promise<Array<EventWindow>> {
        const endedSince = addSeconds(now, -maxClaimSeconds(this.pack));
        const lookahead = addSeconds(now, SCHEDULE_LOOKAHEAD_SECONDS);

        return (await this.windowsBetween(repositories, endedSince, lookahead, worldId))
            .filter((window) => eventState(this.pack, window, now) !== "closed")
            .toSorted(
                (left, right) =>
                    left.startsAt.getTime() - right.startsAt.getTime() ||
                    left.id.localeCompare(right.id)
            );
    }
}

/** What the record of an operator's change says of a window. */
function windowDetails(window: EventWindow) {
    const { templateId, startsAt, endsAt, worldIds } = toEventWindowView(window);

    return { templateId, startsAt, endsAt, worldIds };
}

/** What the record of an operator's change says of a schedule; its choices have their own. */
function scheduleDetails(schedule: EventSchedule) {
    const view = toEventScheduleView(schedule);
    const { templateId, anchorAt, periodSeconds, slots, untilAt, worldIds } = view;

    return { templateId, anchorAt, periodSeconds, slots, untilAt, worldIds };
}

/** The template chosen last for the slot, or null when it still runs its own. */
function lastChoiceOf({ choices }: EventSchedule, offsetSeconds: number): string | null {
    return choices.findLast((choice) => choice.offsetSeconds === offsetSeconds)?.templateId ?? null;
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
