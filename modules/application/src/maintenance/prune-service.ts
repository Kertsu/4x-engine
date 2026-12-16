import {
    ACTION_KEY_LIFETIME_MS,
    addMilliseconds,
    allianceRewardCutoff,
    alliesAt,
    historyEndsAt,
    membershipPruneBefore,
    nodePruneBefore,
    rallyReplaysFor,
    reservationMatchSince,
    spawnPruneBefore,
    type ArrivalTarget,
    type Clock,
    type ContentPack,
    type Repositories,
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
    /** Bases' progress in finalised windows, each with its points and claims. */
    eventProgress: number;
    /** Ranks of leaderboards past the event history. */
    eventRankings: number;
    actionKeys: number;
    /** Product reservations that no receipt can use any more. */
    productReservations: number;
    /** Steps that gave way to the requests in progress. Their rows are left for the next pass. */
    skippedSteps: number;
};

/** One run over every step. */
type PrunePass = {
    /** Rows needed after this are kept. */
    horizon: Date;
    skippedSteps: number;
    signal?: AbortSignal;
};

/**
 * Responsible for deleting rows no settle or read can need again, and keys of old actions (see
 * docs/content-pack/pruning.md). A spawn's rows are cut at spawnPruneBefore and a node's at nodePruneBefore, each
 * limited to `margin` before now and to the earliest arrival of any saved march that has no
 * result yet; an attack goes once both sides have saved past it. Each step (one target, or the
 * attacks) runs alone (see UnitOfWork.tryAlone), so no request is part-way through a read when
 * rows it loads go: one that loaded a march without a result, just before another saved it,
 * finishes first. Requests wait only for one short step, and a step that can't start within about
 * a second is skipped. Safe to run at any time and from several servers.
 */
export class PruneService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly eventHistoryMs: number
    ) {}

    /** Throws the reason of `signal` before the next step once that is aborted. */
    async prune(marginMs: number, signal?: AbortSignal): Promise<PruneCounts> {
        const pass: PrunePass = {
            horizon: addMilliseconds(this.clock.now(), -marginMs),
            skippedSteps: 0,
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
            skippedSteps: pass.skippedSteps,
        };
    }

    /** Runs one step alone and returns how many rows it deleted: none when it gave way. */
    private async runStep(pass: PrunePass, step: Work<number>): Promise<number> {
        return (await this.tryStep(pass, step)) ?? 0;
    }

    /** Runs one step alone and returns its result, or null when it gave way. */
    private async tryStep<Result>(pass: PrunePass, step: Work<Result>): Promise<Result | null> {
        pass.signal?.throwIfAborted();
        const result = await this.unitOfWork.tryAlone(step);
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
    private async settleStaleBases({ horizon, signal }: PrunePass): Promise<number> {
        signal?.throwIfAborted();
        const staleIds = await this.unitOfWork.runLong((repositories) =>
            repositories.bases.staleIds(horizon)
        );
        let settledCount = 0;

        for (const baseId of staleIds) {
            signal?.throwIfAborted();
            // Locked for update, as a player's write path does, so no save races it.
            settledCount += await this.unitOfWork.runLong(async (repositories) => {
                const base = await repositories.bases.findByIdForUpdate(baseId);
                if (!base) {
                    return 0;
                }

                await repositories.bases.update(
                    await settleBase(this.pack, repositories, base, this.clock.now())
                );
                return 1;
            });
        }

        return settledCount;
    }

    private async pruneSpawnArrivals(pass: PrunePass): Promise<number> {
        let removedCount = 0;

        for (const spawn of this.pack.map.spawns) {
            removedCount += await this.runStep(pass, async (repositories) => {
                const limit = await this.pruneLimit(repositories, "spawn", spawn.id, pass.horizon);
                const arrivals = await repositories.spawns.arrivals(limit, [spawn.id]);
                const rallies = await rallyReplaysFor(settleSourcesOf(repositories), arrivals);
                const cut = spawnPruneBefore(this.pack, spawn.id, arrivals, limit, rallies);

                return cut ? repositories.spawns.removeBefore(spawn.id, cut) : 0;
            });
        }

        return removedCount;
    }

    private async pruneNodeArrivals(pass: PrunePass): Promise<number> {
        let removedCount = 0;

        for (const node of this.pack.map.nodes) {
            removedCount += await this.runStep(pass, async (repositories) => {
                const limit = await this.pruneLimit(repositories, "node", node.id, pass.horizon);
                const arrivals = await repositories.nodes.arrivals(limit, [node.id]);
                const allied = await alliesAt(settleSourcesOf(repositories), arrivals);
                const cut = nodePruneBefore(this.pack, node.id, arrivals, limit, allied);

                return cut ? repositories.nodes.removeBefore(node.id, cut) : 0;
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
     * this runs beside requests instead of alone.
     */
    private async pruneReports({ signal }: PrunePass): Promise<void> {
        signal?.throwIfAborted();
        await this.unitOfWork.runLong(({ reports }) => reports.pruneHidden());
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

    /** No row from the earliest arrival of a target's saved marches without a result may go. */
    private async pruneLimit(
        repositories: Repositories,
        target: ArrivalTarget,
        targetId: string,
        horizon: Date
    ): Promise<Date> {
        const pendingSince = (await repositories.bases.pendingSince(target)).get(targetId);

        return pendingSince && pendingSince < horizon ? pendingSince : horizon;
    }
}
