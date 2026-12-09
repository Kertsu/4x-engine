import { randomUUID } from "node:crypto";

import {
    alliesAt,
    arrivalOf,
    attackOf,
    MarchErrors,
    marchPhase,
    nodeArrivalOf,
    nodeArrivalsFor,
    recallMarch,
    settleWith,
    startAttack,
    startGather,
    startMarch,
    type Army,
    type Colony,
    type ContentPack,
    type March,
    type Repositories,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { settleSourcesOf } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";

/** A march goes to a spawn, gathers at a node or attacks another colony. */
export type MarchTarget = { spawnId: string } | { nodeId: string } | { colonyId: string };

/**
 * Responsible for sending marches out and calling them back. Every march's arrival is recorded
 * in the same unit of work that sends it, before it can happen, so every later replay sees it.
 *
 * Every operation throws `NOT_FOUND` for a colony the account doesn't own, and what its core rule
 * throws.
 */
export class MarchService {
    constructor(
        private readonly pack: ContentPack,
        private readonly commands: ColonyCommandRunner
    ) {}

    /**
     * Sends `army` from the colony to a spawn, a node or another colony.
     *
     * Throws `UNKNOWN_COLONY` for a target colony that doesn't exist.
     */
    startMarch(
        accountId: string,
        colonyId: string,
        target: MarchTarget,
        army: Army
    ): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, (colony, now, repositories) => {
            const marchId = randomUUID();

            if ("spawnId" in target) {
                return this.marchToSpawn(
                    repositories,
                    colony,
                    { id: marchId, spawnId: target.spawnId },
                    army,
                    now
                );
            }
            if ("nodeId" in target) {
                return this.marchToNode(
                    repositories,
                    colony,
                    { id: marchId, nodeId: target.nodeId },
                    army,
                    now
                );
            }
            return this.attackColony(
                repositories,
                colony,
                { id: marchId, colonyId: target.colonyId },
                army,
                now
            );
        });
    }

    /**
     * Calls a march back on foot (see recallMarch's `walk`). A march gathering at a node leaves it
     * now; one still on its way never arrives, so its arrival row is removed.
     */
    recallMarch(accountId: string, colonyId: string, marchId: string): Promise<ColonyView> {
        return this.commands.run(accountId, colonyId, async (colony, now, repositories) => {
            const sources = settleSourcesOf(repositories);
            const march = colony.marches.find((candidate) => candidate.id === marchId);
            const nodeArrivals = await nodeArrivalsFor(sources, colony, now);
            const allied = await alliesAt(sources, nodeArrivals);

            const recalled = recallMarch(
                this.pack,
                colony,
                marchId,
                now,
                "walk",
                nodeArrivals,
                allied
            );

            await this.forgetArrival(repositories, march, now);

            return recalled;
        });
    }

    private async marchToSpawn(
        repositories: Repositories,
        colony: Colony,
        march: { id: string; spawnId: string },
        army: Army,
        now: Date
    ): Promise<Colony> {
        const sent = startMarch(this.pack, colony, march, army, now);

        // Recorded before it can happen, so every later read of the spawn replays it.
        await repositories.spawns.addArrival(arrivalOf(latestMarch(sent)));

        return sent;
    }

    private async marchToNode(
        repositories: Repositories,
        colony: Colony,
        march: { id: string; nodeId: string },
        army: Army,
        now: Date
    ): Promise<Colony> {
        const sent = startGather(this.pack, colony, march, army, now);

        // Recorded before it can arrive, so every later replay of the node sees it.
        await repositories.nodes.addArrival(nodeArrivalOf(sent.id, latestMarch(sent)));

        return sent;
    }

    private async attackColony(
        repositories: Repositories,
        colony: Colony,
        march: { id: string; colonyId: string },
        army: Army,
        now: Date
    ): Promise<Colony> {
        const found = await repositories.colonies.findById(march.colonyId);
        if (!found) {
            throw MarchErrors.UNKNOWN_COLONY(`unknown colony "${march.colonyId}"`);
        }

        // Settled to now only to see whether it is shielded; not saved.
        const target = await settleWith(
            this.pack,
            settleSourcesOf(repositories),
            found,
            now,
            "returns"
        );
        const allied = await this.areAllied(repositories, colony.id, target.id);
        const sent = startAttack(this.pack, colony, { id: march.id, target, allied }, army, now);

        // Recorded on the defender before it can land, so every later settle of it lands it.
        await repositories.attacks.add(target.id, attackOf(this.pack, sent, latestMarch(sent)));

        return sent;
    }

    private async areAllied(
        repositories: Repositories,
        colonyId: string,
        otherColonyId: string
    ): Promise<boolean> {
        const allianceId = await repositories.alliances.allianceOf(colonyId);

        return (
            allianceId !== null &&
            allianceId === (await repositories.alliances.allianceOf(otherColonyId))
        );
    }

    /**
     * Updates the recalled march's arrival row. A march gathering at its node leaves it now, so
     * only replays from now on see the change. A march that turned around before arriving has its
     * arrival still in the future, and no reader can have seen its outcome yet: deleting the row
     * changes no observed result, and later replays act as if it was never sent. Same unit of
     * work, so a recall either fully happens or not at all.
     */
    private async forgetArrival(repositories: Repositories, march: March | undefined, now: Date) {
        if (!march) {
            return;
        }

        if (march.nodeId && marchPhase(march, now) === "gathering") {
            await repositories.nodes.recall(march.id, now);
        } else if (march.targetColonyId) {
            await repositories.attacks.remove(march.id);
        } else if (march.nodeId) {
            await repositories.nodes.removeArrival(march.id);
        } else {
            await repositories.spawns.removeArrival(march.id);
        }
    }
}

/** The march a launch just added: launches append it last. */
function latestMarch(colony: Colony): March {
    return colony.marches.at(-1)!;
}
