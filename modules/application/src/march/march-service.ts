import { randomUUID } from "node:crypto";

import {
    attackArrival,
    attackOf,
    isGathering,
    nodeMapPoint,
    nodeMarchArrival,
    recallMarch,
    spawnMapPoint,
    spawnMarchArrival,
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
import type { BaseView } from "../base/base-view.js";
import { getBaseAttackTarget } from "./base-attack-target.js";
import { publishMarchDispatched } from "./march-dispatched.js";
import { publishMarchRecalled } from "./march-recalled.js";
import { recallFromNode } from "./node-arrivals.js";

/** A march goes to a spawn, gathers at a node or attacks another base. */
export type MarchTarget = { spawnId: string } | { nodeId: string } | { baseId: string };

/**
 * Responsible for sending marches out and calling them back. Every march's arrival is put on the
 * scheduled list in the same unit of work that sends it.
 * Each march sent publishes `march.dispatched`, and each one called back `march.recalled`.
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

        if ("spawnId" in target) {
            return this.commands.run(
                accountId,
                baseId,
                (base, now, repositories) =>
                    this.marchToSpawn(repositories, base, { id, ...target }, army, now),
                {
                    sendsTo: (worldId) => spawnMapPoint({ worldId, spawnId: target.spawnId }),
                }
            );
        }

        return this.commands.run(
            accountId,
            baseId,
            (base, now, repositories) =>
                this.marchToNode(repositories, base, { id, ...target }, army, now),
            { sendsTo: (worldId) => nodeMapPoint({ worldId, nodeId: target.nodeId }) }
        );
    }

    /**
     * Calls a march back on foot (see recallMarch's `walk`). A march gathering at a node leaves it
     * now; one still on its way never arrives, so its arrival is removed. That of an attack
     * involves the target too, so both bases are locked.
     */
    recallMarch(accountId: string, baseId: string, marchId: string): Promise<BaseView> {
        return this.commands.run(
            accountId,
            baseId,
            async (base, now, repositories) => {
                const march = base.marches.find((candidate) => candidate.id === marchId);
                const gathered =
                    march && isGathering(march, now)
                        ? await recallFromNode(repositories, base.id, marchId, now)
                        : null;

                const recalled = recallMarch(this.pack, base, marchId, now, "walk", gathered);

                if (!gathered) {
                    await this.forgetArrival(repositories, march!);
                }
                publishMarchRecalled(repositories.domainEvents, base.id, march!);

                return recalled;
            },
            // Without a target too, `now` is no earlier than the base's last save: the march may
            // have been sent later than the clock says it is.
            { lockAlso: ({ attacks }) => attacks.targetIds(baseId, marchId) }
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

        await repositories.arrivals.add(spawnMarchArrival(sent.id, latestMarch(sent)));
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

        await repositories.arrivals.add(nodeMarchArrival(sent.id, latestMarch(sent)));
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

        const attack = attackOf(this.pack, sent, latestMarch(sent));
        await repositories.attacks.add(march.baseId, attack);
        await repositories.arrivals.add(attackArrival(march.baseId, attack));
        publishMarchDispatched(repositories.domainEvents, sent.id, latestMarch(sent));

        return sent;
    }

    /** Takes a march that turned around on its way off the scheduled list: it never arrives. */
    private async forgetArrival({ arrivals, attacks }: Repositories, march: March): Promise<void> {
        await arrivals.remove(march.id);
        if (march.targetBaseId) {
            await attacks.take(march.id);
        }
    }
}

/** The march a launch just added: launches append it last. */
function latestMarch(base: Base): March {
    return base.marches.at(-1)!;
}
