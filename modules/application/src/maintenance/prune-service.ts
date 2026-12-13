import {
    allianceRewardCutoff,
    alliesAt,
    membershipPruneBefore,
    nodePruneBefore,
    rallyReplaysFor,
    spawnPruneBefore,
    type ArrivalTarget,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleColony, settleSourcesOf } from "../colony/colony-settlement.js";

/** How many rows a prune deleted, by table. */
export type PruneCounts = {
    /** Colonies settled and saved because they still waited on something past the margin. */
    settledColonies: number;
    spawnArrivals: number;
    nodeArrivals: number;
    colonyAttacks: number;
    reinforcements: number;
    transfers: number;
    scouts: number;
    /** Alliance stints older than every retained replay and cooldown. */
    memberships: number;
    roleStints: number;
    questProgress: number;
};

/**
 * Responsible for deleting arrival rows no replay can need again (see
 * docs/content-pack/pruning.md). A spawn's rows are cut at spawnPruneBefore and a node's at nodePruneBefore, each
 * limited to `margin` before now and to the earliest arrival of any saved march that has no
 * result yet; an attack goes once both sides have saved past it. Each step (one target, or the
 * attacks) runs alone (see UnitOfWork.runAlone), so no request is part-way through a read when
 * rows it loads go: one that loaded a march without a result, just before another saved it,
 * finishes first. Requests wait only for one short step. Safe to run at any time and from
 * several servers.
 */
export class PruneService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    async pruneArrivals(marginMs: number): Promise<PruneCounts> {
        const horizon = new Date(this.clock.now().getTime() - marginMs);

        const settledColonies = await this.settleStaleColonies(horizon);
        const spawnArrivals = await this.pruneSpawnArrivals(horizon);
        const nodeArrivals = await this.pruneNodeArrivals(horizon);
        const memberships = await this.pruneMemberships(horizon);
        const roleStints = await this.unitOfWork.runAlone((repositories) =>
            repositories.alliances.pruneRoleStints(
                allianceRewardCutoff(this.pack, this.clock.now())
            )
        );

        // An attack stays until its defender and every attacker have saved their results.
        const colonyAttacks = await this.unitOfWork.runAlone((repositories) =>
            repositories.attacks.prune(horizon)
        );
        const reinforcements = await this.unitOfWork.runAlone((repositories) =>
            repositories.reinforcements.prune(horizon)
        );
        const transfers = await this.unitOfWork.runAlone((repositories) =>
            repositories.transfers.prune(horizon)
        );
        const scouts = await this.unitOfWork.runAlone((repositories) =>
            repositories.scouts.prune(horizon)
        );
        const questProgress = await this.unitOfWork.runAlone((repositories) =>
            repositories.colonies.pruneQuestProgress(horizon)
        );

        return {
            settledColonies,
            spawnArrivals,
            nodeArrivals,
            colonyAttacks,
            reinforcements,
            transfers,
            scouts,
            memberships,
            roleStints,
            questProgress,
        };
    }

    /**
     * A colony nobody reads keeps its marches without a result, and those would hold every later
     * row at their targets forever. Settles and saves each such colony, exactly as its player's
     * next request would: the same results, saved now instead. Returns how many.
     */
    private async settleStaleColonies(horizon: Date): Promise<number> {
        const staleIds = await this.unitOfWork.run((repositories) =>
            repositories.colonies.staleIds(horizon)
        );
        let settledCount = 0;

        for (const colonyId of staleIds) {
            // Locked for update, as a player's write path does, so no save races it.
            settledCount += await this.unitOfWork.run(async (repositories) => {
                const colony = await repositories.colonies.findByIdForUpdate(colonyId);
                if (!colony) {
                    return 0;
                }

                await repositories.colonies.update(
                    await settleColony(this.pack, repositories, colony, this.clock.now())
                );
                return 1;
            });
        }

        return settledCount;
    }

    private async pruneSpawnArrivals(horizon: Date): Promise<number> {
        let removedCount = 0;

        for (const spawn of this.pack.map.spawns) {
            removedCount += await this.unitOfWork.runAlone(async (repositories) => {
                const limit = await this.pruneLimit(repositories, "spawn", spawn.id, horizon);
                const arrivals = await repositories.spawns.arrivals(limit, [spawn.id]);
                const rallies = await rallyReplaysFor(settleSourcesOf(repositories), arrivals);
                const cut = spawnPruneBefore(this.pack, spawn.id, arrivals, limit, rallies);

                return cut ? repositories.spawns.removeBefore(spawn.id, cut) : 0;
            });
        }

        return removedCount;
    }

    private async pruneNodeArrivals(horizon: Date): Promise<number> {
        let removedCount = 0;

        for (const node of this.pack.map.nodes) {
            removedCount += await this.unitOfWork.runAlone(async (repositories) => {
                const limit = await this.pruneLimit(repositories, "node", node.id, horizon);
                const arrivals = await repositories.nodes.arrivals(limit, [node.id]);
                const allied = await alliesAt(settleSourcesOf(repositories), arrivals);
                const cut = nodePruneBefore(this.pack, node.id, arrivals, limit, allied);

                return cut ? repositories.nodes.removeBefore(node.id, cut) : 0;
            });
        }

        return removedCount;
    }

    /** Deletes the stints no replay or cooldown can ask about again (see membershipPruneBefore). */
    private pruneMemberships(horizon: Date): Promise<number> {
        return this.unitOfWork.runAlone(async (repositories) => {
            const before = membershipPruneBefore(this.pack, this.clock.now(), {
                horizon,
                earliestNodeArrival: await repositories.nodes.earliest(),
                earliestPendingAttack: await repositories.attacks.earliestPending(),
                earliestRallyLaunch: await repositories.rallies.earliestLaunch(),
                earliestUnsettledScout: await repositories.scouts.earliestUnsettled(),
            });

            return repositories.alliances.pruneMemberships(before);
        });
    }

    /** No row from the earliest arrival of a target's saved marches without a result may go. */
    private async pruneLimit(
        repositories: Repositories,
        target: ArrivalTarget,
        targetId: string,
        horizon: Date
    ): Promise<Date> {
        const pendingSince = (await repositories.colonies.pendingSince(target)).get(targetId);

        return pendingSince && pendingSince < horizon ? pendingSince : horizon;
    }
}
