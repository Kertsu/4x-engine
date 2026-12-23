import {
    ACTION_KEY_LIFETIME_MS,
    addMilliseconds,
    ArrivalPending,
    MS_PER_DAY,
    allianceRewardCutoff,
    alliesAt,
    historyEndsAt,
    MAX_COLLAPSE_SECONDS,
    membershipPruneBefore,
    MS_PER_SECOND,
    nodePruneBefore,
    rallyReplaysFor,
    scheduleIdOf,
    reservationMatchSince,
    spawnPruneBefore,
    type Clock,
    type ContentPack,
    type HiddenReports,
    type NodePoint,
    type Repositories,
    type SpawnPoint,
    type UnitOfWork,
    type Work,
} from "@4x-engine/core";

import { settleBase, settleSourcesOf } from "../base/base-settlement.js";

/**
 * How many rows one step may delete, so a transaction stays short when a big event is cleaned up.
 */
const EVENT_BATCH_SIZE = 1_000;

/** How many keys one unit of work deletes, so that none holds many locks or runs long. */
const ACTION_KEY_BATCH_SIZE = 1000;

/** How many product reservations one unit of work deletes, for the same reason. */
const RESERVATION_BATCH_SIZE = 1000;

/** How many sessions, or spent refresh tokens, one unit of work deletes, for the same reason. */
const SESSION_BATCH_SIZE = 1000;

/** How many prizes one unit of work deletes, for the same reason. */
const PRIZE_BATCH_SIZE = 1000;

/** How many alliance invites one unit of work deletes, for the same reason. */
const INVITE_BATCH_SIZE = 1000;

/** How many reports one unit of work deletes, for the same reason. */
const REPORT_BATCH_SIZE = 1000;

/** How many live tickets one unit of work deletes, for the same reason. */
const LIVE_TICKET_BATCH_SIZE = 1000;

/** How many pushes one unit of work deletes, for the same reason. */
const NOTIFICATION_BATCH_SIZE = 1000;

/** How long an arrival ended instead of applied is kept for operators. */
export const ENDED_ARRIVAL_DAYS = 30;

/** How many rows a prune deleted, by table. */
export type PruneCounts = {
    /** Bases settled and saved because they still waited on something past the margin. */
    settledBases: number;
    spawnArrivals: number;
    nodeArrivals: number;
    baseAttacks: number;
    reinforcements: number;
    transfers: number;
    scouts: number;
    /** Alliance stints older than every retained replay and cooldown. */
    memberships: number;
    roleStints: number;
    questProgress: number;
    /** Bases' progress in frozen windows, each with its points and claims. */
    eventProgress: number;
    /** Ranks of leaderboards past the event history. */
    eventRankings: number;
    actionKeys: number;
    /** Product reservations that no receipt can use any more. */
    productReservations: number;
    /** Sessions that expired, revoked or not, with their spent refresh tokens. */
    sessions: number;
    /** Spent refresh tokens that would have expired by themselves. */
    spentRefreshTokens: number;
    /** Prizes claimed or expired before the margin. */
    prizes: number;
    /** Invites to join an alliance that expired before the margin. */
    allianceInvites: number;
    /** Tickets into the live socket that expired unused before the margin. */
    liveTickets: number;
    /**
     * Bases left for the next pass, because an arrival involving them can't be processed now
     * (`ARRIVAL_PENDING`): not settled, and the rows of a step that read them not pruned.
     */
    pendingBases: Array<string>;
    /** Arrivals ended safely instead of applied, ENDED_ARRIVAL_DAYS after they were ended. */
    endedArrivals: number;
    /** Pushes that ended, or were due, before the margin. */
    notifications: number;
    /** Steps that gave way to the requests in progress. Their rows are left for the next pass. */
    skippedSteps: number;
};

/** One run over every step. */
type PrunePass = {
    /** Rows needed after this are kept. */
    horizon: Date;
    skippedSteps: number;
    pendingBases: Set<string>;
    signal?: AbortSignal;
};

/**
 * Responsible for deleting rows no settle or read can need again, keys of old actions, and
 * sessions past their time (see docs/content-pack/pruning.md). A spawn's rows on one world's map
 * are cut at spawnPruneBefore and a node's at nodePruneBefore, each limited to `margin` before now
 * and to the earliest arrival of any saved march there that has no result yet; an attack goes once
 * both sides have saved past it. Each step (one target on one map, or the attacks) runs alone (see
 * UnitOfWork.tryAlone), so no request is part-way through a read when rows it loads go: one that
 * loaded a march without a result, just before another saved it, finishes first. Requests wait
 * only for one short step, and a step that can't start within about a second is skipped. Safe to
 * run at any time and from several servers.
 */
export class PruneService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly eventHistoryMs: number,
        /** How long a refresh token works, and a session after its last refresh. */
        private readonly sessionLifetimeMs: number
    ) {}

    /** Throws the reason of `signal` before the next step once that is aborted. */
    async prune(marginMs: number, signal?: AbortSignal): Promise<PruneCounts> {
        const pass: PrunePass = {
            horizon: addMilliseconds(this.clock.now(), -marginMs),
            skippedSteps: 0,
            pendingBases: new Set(),
            signal,
        };
        const { horizon } = pass;

        const settledBases = await this.settleStaleBases(pass);
        const spawnArrivals = await this.pruneSpawnArrivals(pass);
        const nodeArrivals = await this.pruneNodeArrivals(pass);
        const memberships = await this.pruneMemberships(pass);
        const roleStints = await this.runStep(pass, ({ alliances }) =>
            alliances.pruneRoleStints(allianceRewardCutoff(this.pack, this.clock.now()))
        );

        // An attack stays until its defender and every attacker have saved their results.
        const baseAttacks = await this.runStep(pass, ({ attacks }) => attacks.prune(horizon));
        const reinforcements = await this.runStep(pass, (repositories) =>
            repositories.reinforcements.prune(horizon)
        );
        const transfers = await this.runStep(pass, (repositories) =>
            repositories.transfers.prune(horizon)
        );
        const scouts = await this.runStep(pass, (repositories) =>
            repositories.scouts.prune(horizon)
        );
        const questProgress = await this.runStep(pass, ({ bases }) =>
            bases.pruneQuestProgress(horizon)
        );
        const eventProgress = await this.pruneEventProgress(pass);
        const eventRankings = await this.pruneEventRankings(pass);
        await this.pruneReports(pass);
        const actionKeys = await this.pruneActionKeys(pass);
        const productReservations = await this.pruneProductReservations(pass);
        const sessions = await this.pruneBatches(pass, ({ sessions: repository }, before) =>
            repository.pruneExpired(before, SESSION_BATCH_SIZE)
        );
        const spentRefreshTokens = await this.pruneBatches(
            pass,
            ({ sessions: repository }, before) => repository.pruneSpent(before, SESSION_BATCH_SIZE)
        );
        const prizes = await this.prunePrizes(pass);
        const allianceInvites = await this.pruneAllianceInvites(pass);
        const liveTickets = await this.pruneLiveTickets(pass);
        const endedArrivals = await this.pruneEndedArrivals(pass);
        const notifications = await this.pruneNotifications(pass);

        return {
            settledBases,
            spawnArrivals,
            nodeArrivals,
            baseAttacks,
            reinforcements,
            transfers,
            scouts,
            memberships,
            roleStints,
            questProgress,
            eventProgress,
            eventRankings,
            actionKeys,
            productReservations,
            sessions,
            spentRefreshTokens,
            prizes,
            allianceInvites,
            liveTickets,
            endedArrivals,
            pendingBases: [...pass.pendingBases],
            notifications,
            skippedSteps: pass.skippedSteps,
        };
    }

    /** Runs one step alone and returns how many rows it deleted: none when it gave way. */
    private async runStep(pass: PrunePass, step: Work<number>): Promise<number> {
        return (await this.tryStep(pass, step)) ?? 0;
    }

    /**
     * Runs one step alone and returns its result, or null when it gave way, or when it read a base
     * with an arrival that can't be processed now: its rows stay for the next pass.
     */
    private async tryStep<Result>(pass: PrunePass, step: Work<Result>): Promise<Result | null> {
        pass.signal?.throwIfAborted();
        const result = await this.leavingPending(pass, () => this.unitOfWork.tryAlone(step));
        if (result === null) {
            pass.skippedSteps += 1;
        }

        return result;
    }

    /**
     * A base nobody reads keeps its marches without a result, and those would hold every later
     * row at their targets forever. Settles and saves each such base, exactly as its player's
     * next request would: the same results, saved now instead. Returns how many.
     */
    private async settleStaleBases(pass: PrunePass): Promise<number> {
        const { horizon, signal } = pass;
        signal?.throwIfAborted();
        const staleIds = await this.unitOfWork.runLong((repositories) =>
            repositories.bases.staleIds(horizon)
        );
        let settledCount = 0;

        for (const baseId of staleIds) {
            signal?.throwIfAborted();
            // Locked for update, as a player's write path does, so no save races it.
            const settled = await this.leavingPending(pass, () =>
                this.unitOfWork.runLong(async (repositories) => {
                    const base = await repositories.bases.findByIdForUpdate(baseId);
                    if (!base) {
                        return 0;
                    }

                    await repositories.bases.update(
                        await settleBase(this.pack, repositories, base, this.clock.now())
                    );
                    return 1;
                })
            );
            settledCount += settled ?? 0;
        }

        return settledCount;
    }

    /**
     * One step per spawn of the pack on each world's map that has rows: each world's are cut by
     * that world's arrivals and marches alone.
     */
    private async pruneSpawnArrivals(pass: PrunePass): Promise<number> {
        pass.signal?.throwIfAborted();
        const spawnIds = new Set(this.pack.map.spawns.map((spawn) => spawn.id));
        const points = await this.unitOfWork.runLong(({ spawns }) => spawns.points());
        let removedCount = 0;

        for (const point of points.filter(({ spawnId }) => spawnIds.has(spawnId))) {
            removedCount += await this.runStep(pass, async (repositories) => {
                const limit = await this.pruneLimit(repositories, point, pass.horizon);
                const arrivals = await repositories.spawns.arrivals(limit, [point]);
                const rallies = await rallyReplaysFor(settleSourcesOf(repositories), arrivals);
                const cut = spawnPruneBefore(this.pack, point, arrivals, limit, rallies);

                return cut ? repositories.spawns.removeBefore(point, cut) : 0;
            });
        }

        return removedCount;
    }

    /** Like pruneSpawnArrivals: one step per node of the pack on each world's map with rows. */
    private async pruneNodeArrivals(pass: PrunePass): Promise<number> {
        pass.signal?.throwIfAborted();
        const nodeIds = new Set(this.pack.map.nodes.map((node) => node.id));
        const points = await this.unitOfWork.runLong(({ nodes }) => nodes.points());
        let removedCount = 0;

        for (const point of points.filter(({ nodeId }) => nodeIds.has(nodeId))) {
            removedCount += await this.runStep(pass, async (repositories) => {
                const limit = await this.pruneLimit(repositories, point, pass.horizon);
                const arrivals = await repositories.nodes.arrivals(limit, [point]);
                const allied = await alliesAt(settleSourcesOf(repositories), arrivals);
                const cut = nodePruneBefore(this.pack, point, arrivals, limit, allied);

                return cut ? repositories.nodes.removeBefore(point, cut) : 0;
            });
        }

        return removedCount;
    }

    /** Deletes the stints no replay or cooldown can ask about again (see membershipPruneBefore). */
    private pruneMemberships(pass: PrunePass): Promise<number> {
        return this.runStep(pass, async (repositories) => {
            const before = membershipPruneBefore(this.pack, this.clock.now(), {
                horizon: pass.horizon,
                earliestNodeArrival: await repositories.nodes.earliest(),
                earliestPendingAttack: await repositories.attacks.earliestPending(),
                earliestRallyLaunch: await repositories.rallies.earliestLaunch(),
                earliestUnsettledScout: await repositories.scouts.earliestUnsettled(),
                frozenThrough: await this.frozenThrough(repositories),
            });

            return repositories.alliances.pruneMemberships(before);
        });
    }

    /**
     * Deletes the progress nothing needs any more (see EventRepository.finishedProgress), a batch
     * at a time, until none is left or a batch gives way. What is finished stays finished, so
     * only the delete runs alone: a request that loaded the base earlier could save it back.
     */
    private async pruneEventProgress(pass: PrunePass): Promise<number> {
        let removedCount = 0;

        while (true) {
            pass.signal?.throwIfAborted();
            const finished = await this.unitOfWork.runLong(({ events }) =>
                events.finishedProgress(pass.horizon, EVENT_BATCH_SIZE)
            );
            if (finished.length === 0) {
                return removedCount;
            }
            const removed = await this.tryStep(pass, ({ events }) =>
                events.deleteProgress(finished)
            );
            removedCount += removed ?? 0;
            if (removed === null || finished.length < EVENT_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Closes the leaderboards past the event history, then deletes their ranks (see
     * EventRepository.deleteRanks). Only the closing runs alone: no read is then part-way through
     * them, and none starts later, so the ranks go a batch at a time beside requests.
     */
    private async pruneEventRankings(pass: PrunePass): Promise<number> {
        const now = this.clock.now();
        pass.signal?.throwIfAborted();
        // Its history ends no earlier than `eventHistoryMs` after a window does.
        const results = await this.unitOfWork.runLong(({ events }) =>
            events.resultsWithRankings(addMilliseconds(now, -this.eventHistoryMs))
        );
        const expiredIds = results
            .filter(({ window }) => now >= historyEndsAt(this.pack, window, this.eventHistoryMs))
            .map(({ window }) => window.id);
        if (expiredIds.length > 0) {
            await this.tryStep(pass, async ({ events }) => {
                await events.closeRankings(expiredIds);
                return true;
            });
        }

        pass.signal?.throwIfAborted();
        const closedIds = await this.unitOfWork.runLong(({ events }) => events.closedRankingIds());
        let removedCount = 0;
        for (const windowId of closedIds) {
            let batchCount = 0;
            do {
                pass.signal?.throwIfAborted();
                batchCount = await this.unitOfWork.runLong(({ events }) =>
                    events.deleteRanks(windowId, EVENT_BATCH_SIZE)
                );
                removedCount += batchCount;
            } while (batchCount === EVENT_BATCH_SIZE);
        }

        return removedCount;
    }

    /**
     * Deletes the reports past the newest KEPT_REPORTS of each inbox. No replay reads a report, so
     * this runs beside requests, a batch at a time. Finding the inboxes that hide reports reads
     * the whole table, so it does that once, and each batch reads only its own inboxes.
     */
    private async pruneReports({ signal }: PrunePass): Promise<void> {
        signal?.throwIfAborted();
        const crowded = await this.unitOfWork.runLong(({ reports }) => reports.hiddenCounts());

        for (const baseIds of reportBatches(crowded)) {
            let removed = 0;
            do {
                signal?.throwIfAborted();
                removed = await this.unitOfWork.runLong(({ reports }) =>
                    reports.pruneHidden(baseIds, REPORT_BATCH_SIZE)
                );
            } while (removed === REPORT_BATCH_SIZE);
        }
    }

    /**
     * Deletes the keys of actions too old to be repeated. The margin doesn't apply: no replay
     * reads a key. Runs beside requests, a batch at a time.
     */
    private async pruneActionKeys({ signal }: PrunePass): Promise<number> {
        const before = new Date(this.clock.now().getTime() - ACTION_KEY_LIFETIME_MS);
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ actionKeys }) =>
                actionKeys.prune(before, ACTION_KEY_BATCH_SIZE)
            );
            removedCount += removed;
            if (removed < ACTION_KEY_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes expired reservations that no receipt can use any more: a receipt uses one reserved
     * up to RESERVATION_MATCH_MS before it arrives, and the margin covers servers whose clocks
     * differ. A reservation decides nothing a replay reads, so this runs beside requests, a batch
     * at a time.
     */
    private async pruneProductReservations({ horizon, signal }: PrunePass): Promise<number> {
        const cut = {
            reservedBefore: reservationMatchSince(horizon),
            expiredBefore: horizon,
            limit: RESERVATION_BATCH_SIZE,
        };
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ receipts }) =>
                receipts.pruneReservations(cut)
            );
            removedCount += removed;
            if (removed < RESERVATION_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes the pushes that ended (sent, skipped, failed) before the margin, and at least the
     * longest collapse ago, since a sent one holds back the next of its key. Deletes too a push
     * that was due as long ago and never ended: no server sent it then, and it is too late now.
     * So with a margin of 0, a push not sent yet still has a day. No replay reads a push, so this
     * runs beside requests, a batch at a time, and passes over one that a dispatcher or an action
     * holds.
     */
    private async pruneNotifications({ horizon, signal }: PrunePass): Promise<number> {
        const collapseEnd = addMilliseconds(
            this.clock.now(),
            -MAX_COLLAPSE_SECONDS * MS_PER_SECOND
        );
        const finishedBefore = collapseEnd < horizon ? collapseEnd : horizon;
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ notifications }) =>
                notifications.prune(finishedBefore, finishedBefore, NOTIFICATION_BATCH_SIZE)
            );
            removedCount += removed;
            if (removed < NOTIFICATION_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes, a batch at a time, what has had a session lifetime and the margin since it was
     * last refreshed or issued: a refresh with it would fail by then anyway, and an access token
     * of it ran out long before. The margin covers servers whose clocks differ. No replay reads
     * a session, so this runs beside requests, and passes over a session a refresh holds.
     */
    private async pruneBatches(
        { horizon, signal }: PrunePass,
        deleteBatch: (repositories: Repositories, before: Date) => Promise<number>
    ): Promise<number> {
        const before = addMilliseconds(horizon, -this.sessionLifetimeMs);
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong((repositories) =>
                deleteBatch(repositories, before)
            );
            removedCount += removed;
            if (removed < SESSION_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes the live tickets that expired before the horizon. Nothing but a connect reads one, and
     * it takes only those that still work, so this runs beside requests, a batch at a time.
     */
    private async pruneLiveTickets({ horizon, signal }: PrunePass): Promise<number> {
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ liveTickets }) =>
                liveTickets.pruneExpired(horizon, LIVE_TICKET_BATCH_SIZE)
            );
            removedCount += removed;
            if (removed < LIVE_TICKET_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes the prizes claimed or expired before the horizon; one without an end waits until it
     * is claimed. A claim only reads prizes it can still credit, so this runs beside requests, a
     * batch at a time.
     */
    private async prunePrizes({ horizon, signal }: PrunePass): Promise<number> {
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ prizes }) =>
                prizes.prune(horizon, PRIZE_BATCH_SIZE)
            );
            removedCount += removed;
            if (removed < PRIZE_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * Deletes the arrivals ended ENDED_ARRIVAL_DAYS ago, which operators no longer need. Nothing
     * reads them but operators, so this runs beside requests.
     */
    private async pruneEndedArrivals({ signal }: PrunePass): Promise<number> {
        signal?.throwIfAborted();
        const before = addMilliseconds(this.clock.now(), -ENDED_ARRIVAL_DAYS * MS_PER_DAY);

        return this.unitOfWork.runLong(({ arrivals }) => arrivals.pruneEnded(before));
    }

    /**
     * Runs `work`, or notes the base of an arrival that can't be processed now and returns null,
     * so that one base doesn't stop maintenance for every other.
     */
    private async leavingPending<Result>(
        pass: PrunePass,
        work: () => Promise<Result | null>
    ): Promise<Result | null> {
        try {
            return await work();
        } catch (error) {
            if (!(error instanceof ArrivalPending)) {
                throw error;
            }
            pass.pendingBases.add(error.baseId ?? "unknown");
            return null;
        }
    }

    /**
     * Deletes the invites to join an alliance that expired before the horizon. They count for
     * nothing from their end on, and no replay reads one; the margin covers servers whose clocks
     * differ. So this runs beside requests, a batch at a time.
     */
    private async pruneAllianceInvites({ horizon, signal }: PrunePass): Promise<number> {
        let removedCount = 0;

        for (;;) {
            signal?.throwIfAborted();
            const removed = await this.unitOfWork.runLong(({ allianceInvites }) =>
                allianceInvites.prune(horizon, INVITE_BATCH_SIZE)
            );
            removedCount += removed;
            if (removed < INVITE_BATCH_SIZE) {
                return removedCount;
            }
        }
    }

    /**
     * The time by which every window has frozen, for the stints a freeze still asks about: the
     * freeze cursor, or earlier for a window it has passed that has points and no result yet (say
     * its template is missing), and for the windows it passed without a result because their
     * template was missing (see EventRepository.passedWindows). Null before the first freeze.
     */
    private async frozenThrough({ events }: Repositories): Promise<Date | null> {
        const cursor = await events.frozenThrough();
        if (cursor === null) {
            return null;
        }
        const unfrozen = await events.unfrozenWindows();
        const windows = await events.windowsByIds(
            unfrozen.flatMap(({ windowId, savedEndsAt }) =>
                savedEndsAt === null && scheduleIdOf(windowId) === null ? [windowId] : []
            )
        );
        const ends = [
            ...unfrozen.flatMap(({ savedEndsAt }) => (savedEndsAt ? [savedEndsAt] : [])),
            ...windows.map((window) => window.endsAt),
        ];
        const passedSince = await events.passedSince();

        return new Date(
            Math.min(
                cursor.getTime(),
                ...ends.map((end) => end.getTime() - 1),
                ...(passedSince ? [passedSince.getTime()] : [])
            )
        );
    }

    /**
     * No row from the earliest arrival of the saved marches without a result at that spawn or node
     * of that world's map may go.
     */
    private async pruneLimit(
        repositories: Repositories,
        point: SpawnPoint | NodePoint,
        horizon: Date
    ): Promise<Date> {
        const pendingSince = await repositories.bases.pendingSince(point);

        return pendingSince && pendingSince < horizon ? pendingSince : horizon;
    }
}

/**
 * The bases in groups that hide fewer than REPORT_BATCH_SIZE reports together, so that inboxes that
 * hide a few share one transaction, which isn't full and so ends the group. One that hides more is
 * a group of its own and takes several.
 */
function reportBatches(crowded: ReadonlyArray<HiddenReports>): Array<Array<string>> {
    const batches: Array<Array<string>> = [];
    let room = 0;
    // The smallest first, so that no big one comes between those that share.
    for (const { baseId, count } of crowded.toSorted((left, right) => left.count - right.count)) {
        if (count > room) {
            batches.push([]);
            room = REPORT_BATCH_SIZE - 1;
        }
        batches.at(-1)!.push(baseId);
        room -= count;
    }

    return batches;
}
