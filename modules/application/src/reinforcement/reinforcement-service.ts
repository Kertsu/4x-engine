import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    recallReinforcement,
    startReinforcement,
    type Army,
    type ContentPack,
    type Repositories,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { settleColony } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";
import { getColonyAttackTarget } from "../march/colony-attack-target.js";

/**
 * Sends troops to allies and calls them back. Both colony rows are locked so two senders can't
 * both take a host's last garrison capacity.
 *
 * Every operation throws `NOT_FOUND` for a colony the account doesn't own.
 */
export class ReinforcementService {
    constructor(
        private readonly pack: ContentPack,
        private readonly commands: ColonyCommandRunner
    ) {}

    /**
     * Sends `army` to an allied host. Throws `UNKNOWN_COLONY` for a missing host or the colony
     * itself, and what `startReinforcement` throws.
     */
    send(accountId: string, colonyId: string, hostId: string, army: Army): Promise<ColonyView> {
        return this.commands.run(
            accountId,
            colonyId,
            async (colony, now, repositories) => {
                const allianceId = await repositories.alliances.allianceOf(colonyId);
                const { target: host, allied } = await getColonyAttackTarget(
                    this.pack,
                    repositories,
                    hostId,
                    allianceId,
                    now
                );

                const sent = startReinforcement(
                    this.pack,
                    colony,
                    { id: randomUUID(), host, allied },
                    army,
                    now
                );

                await repositories.reinforcements.insert(sent.reinforcement);
                return sent.colony;
            },
            { lockAlso: [hostId] }
        );
    }

    /**
     * The sender or the host turns a deployment home. Throws `NOT_FOUND` for one the colony
     * neither sent nor still hosts, and `REINFORCEMENT_NOT_RECALLABLE` once it is recalled.
     */
    recall(accountId: string, colonyId: string, reinforcementId: string): Promise<ColonyView> {
        return this.commands.run(
            accountId,
            colonyId,
            async (colony, now, repositories) => {
                const row = colony.reinforcements.find(
                    (candidate) => candidate.id === reinforcementId
                );
                if (!row) {
                    throw CommonErrors.NOT_FOUND("reinforcement not found");
                }

                const recalled = recallReinforcement(row, now);
                await repositories.reinforcements.recall(recalled);

                const reinforcements = colony.reinforcements.map((existing) =>
                    existing.id === recalled.id ? recalled : existing
                );
                return settleColony(this.pack, repositories, { ...colony, reinforcements }, now);
            },
            {
                lockAlso: ({ reinforcements }) =>
                    reinforcements.participantIds(reinforcementId, colonyId),
            }
        );
    }
}

/**
 * Recalls, at `now`, every deployment sent by or to the colonies leaving an alliance. Run it in
 * the membership change's exclusive unit of work, so no send can slip between the two.
 */
export async function recallReinforcementsOf(
    repositories: Repositories,
    colonyIds: string[],
    now: Date
): Promise<void> {
    for (const row of await repositories.reinforcements.activeInvolving(colonyIds)) {
        await repositories.reinforcements.recall(recallReinforcement(row, now));
    }
}
