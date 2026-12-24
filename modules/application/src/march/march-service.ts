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
    startAttack,
    startGather,
    startMarch,
    type Army,
    type Base,
    type ContentPack,
    type March,
    type Repositories,
} from "@4x-engine/core";

import type { ActionRepositories } from "../action/player-actions.js";
import type { BaseCommandRunner } from "../base/base-commands.js";
import { settleSourcesOf } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { getBaseAttackTarget } from "./base-attack-target.js";
import { publishMarchDispatched } from "./march-dispatched.js";

/** A march goes to a spawn, gathers at a node or attacks another base. */
export type MarchTarget = { spawnId: string } | { nodeId: string } | { baseId: string };

/**
 * Responsible for sending marches out and calling them back. Every march's arrival is recorded
 * in the same unit of work that sends it, before it can happen, so every later replay sees it.
 * Each march sent publishes `march.dispatched`.
 *
 * Every operation throws `NOT_FOUND` for a base the account doesn't own, and what its core rule
 * throws.
 */
export class MarchService {
    constructor(
        private readonly pack: ContentPack,
        private readonly commands: BaseCommandRunner
    ) {}

    /**
     * Sends `army` from the base to a spawn, a node or another base.
     *
     * Throws `UNKNOWN_BASE` for a target base that doesn't exist.
     */
    startMarch(
        accountId: string,
        baseId: string,
        target: MarchTarget,
        army: Army
    ): Promise<BaseView> {
        const id = randomUUID();
        if ("baseId" in target) {
            return this.commands.run(
                accountId,
                baseId,
                (base, now, repositories) =>
                    this.attackBase(repositories, base, { id, ...target }, army, now),
                { lockAlso: [target.baseId] }
            );
        }

        return this.commands.run(accountId, baseId, (base, now, repositories) =>
            "spawnId" in target
                ? this.marchToSpawn(repositories, base, { id, ...target }, army, now)
                : this.marchToNode(repositories, base, { id, ...target }, army, now)
        );
    }

    /**
     * Calls a march back on foot (see recallMarch's `walk`). A march gathering at a node leaves it
     * now; one still on its way never arrives, so its arrival row is removed.
     *
     * Throws `MARCH_NOT_RECALLABLE` too for an attack whose landing the defender has saved: a
     * server whose clock is ahead can do that a little before `now`.
     */
    recallMarch(accountId: string, baseId: string, marchId: string): Promise<BaseView> {
        return this.commands.run(
            accountId,
            baseId,
            async (base, now, repositories) => {
                const sources = settleSourcesOf(repositories);
                const march = base.marches.find((candidate) => candidate.id === marchId);
                const nodeArrivals = await nodeArrivalsFor(sources, base, now);
                const allied = await alliesAt(sources, nodeArrivals);

                const recalled = recallMarch(
                    this.pack,
                    base,
                    marchId,
                    now,
                    "walk",
                    nodeArrivals,
                    allied
                );

                await this.forgetArrival(repositories, march, now);

                return recalled;
            },
            // No other base, but the march may have been sent later than the clock says it is.
            { lockAlso: [] }
        );
    }

    private async marchToSpawn(
        repositories: ActionRepositories,
        base: Base,
        march: { id: string; spawnId: string },
        army: Army,
        now: Date
    ): Promise<Base> {
        const sent = startMarch(this.pack, base, march, army, now);

        // Recorded before it can happen, so every later read of the spawn replays it.
        await repositories.spawns.addArrival(arrivalOf(latestMarch(sent)));
        publishMarchDispatched(repositories.domainEvents, sent.id, latestMarch(sent));

        return sent;
    }

    private async marchToNode(
        repositories: ActionRepositories,
        base: Base,
        march: { id: string; nodeId: string },
        army: Army,
        now: Date
    ): Promise<Base> {
        const sent = startGather(this.pack, base, march, army, now);

        // Recorded before it can arrive, so every later replay of the node sees it.
        await repositories.nodes.addArrival(nodeArrivalOf(sent.id, latestMarch(sent)));
        publishMarchDispatched(repositories.domainEvents, sent.id, latestMarch(sent));

        return sent;
    }

    private async attackBase(
        repositories: ActionRepositories,
        base: Base,
        march: { id: string; baseId: string },
        army: Army,
        now: Date
    ): Promise<Base> {
        const allianceId = await repositories.alliances.allianceOf(base.id);
        const target = await getBaseAttackTarget(
            this.pack,
            repositories,
            march.baseId,
            allianceId,
            now
        );
        const sent = startAttack(this.pack, base, { id: march.id, ...target }, army, now);

        // Recorded on the defender before it can land, so every later settle of it lands it.
        await repositories.attacks.add(march.baseId, attackOf(this.pack, sent, latestMarch(sent)));
        publishMarchDispatched(repositories.domainEvents, sent.id, latestMarch(sent));

        return sent;
    }

    /**
     * Updates the recalled march's arrival row. A march gathering at its node leaves it now, so
     * only replays from now on see the change. A march that turned around before arriving has its
     * arrival still in the future, and no reader can have seen its outcome yet: deleting the row
     * changes no observed result, and later replays act as if it was never sent. Same unit of
     * work, so a recall either fully happens or not at all. The one exception is an attack that a
     * server whose clock is ahead has landed already: it stays, and the recall is refused.
     */
    private async forgetArrival(repositories: Repositories, march: March | undefined, now: Date) {
        if (!march) {
            return;
        }

        if (march.nodeId && marchPhase(march, now) === "gathering") {
            await repositories.nodes.recall(march.id, now);
        } else if (march.targetBaseId) {
            if (!(await repositories.attacks.remove(march.id))) {
                throw MarchErrors.MARCH_NOT_RECALLABLE("the march has landed");
            }
        } else if (march.nodeId) {
            await repositories.nodes.removeArrival(march.id);
        } else {
            await repositories.spawns.removeArrival(march.id);
        }
    }
}

/** The march a launch just added: launches append it last. */
function latestMarch(base: Base): March {
    return base.marches.at(-1)!;
}
