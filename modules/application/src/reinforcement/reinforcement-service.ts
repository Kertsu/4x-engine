import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    reinforcementArrival,
    startReinforcement,
    type Army,
    type ContentPack,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { settleBase } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { getBaseAttackTarget } from "../march/base-attack-target.js";
import { turnHome } from "./reinforcement-recall.js";

/**
 * Sends troops to allies and calls them back. Both base rows are locked, so two senders can't
 * both take a host's last garrison capacity, and neither base is saved past an arrival that isn't
 * published yet.
 *
 * Every operation throws `NOT_FOUND` for a base the account doesn't own.
 */
export class ReinforcementService {
    constructor(
        private readonly pack: ContentPack,
        private readonly commands: BaseCommandRunner
    ) {}

    /**
     * Sends `army` to an allied host, and puts its arrival on the list in the same transaction (see
     * reinforcementArrivals). Throws `UNKNOWN_BASE` for a missing host or the base
     * itself, and what `startReinforcement` throws.
     */
    send(accountId: string, baseId: string, hostId: string, army: Army): Promise<BaseView> {
        return this.commands.run(
            accountId,
            baseId,
            async (base, now, repositories) => {
                const allianceId = await repositories.alliances.allianceOf(baseId);
                const { target: host, allied } = await getBaseAttackTarget(
                    this.pack,
                    repositories,
                    hostId,
                    allianceId,
                    now
                );

                const sent = startReinforcement(
                    this.pack,
                    base,
                    { id: randomUUID(), host, allied },
                    army,
                    now
                );

                await repositories.reinforcements.insert(sent.reinforcement);
                await repositories.arrivals.add(reinforcementArrival(sent.reinforcement));
                return sent.base;
            },
            { lockAlso: [hostId] }
        );
    }

    /**
     * The sender or the host turns a deployment home. Throws `NOT_FOUND` for one the base
     * neither sent nor still hosts, and `REINFORCEMENT_NOT_RECALLABLE` once it is recalled.
     */
    recall(accountId: string, baseId: string, reinforcementId: string): Promise<BaseView> {
        return this.commands.run(
            accountId,
            baseId,
            async (base, now, repositories) => {
                const row = base.reinforcements.find(
                    (candidate) => candidate.id === reinforcementId
                );
                if (!row) {
                    throw CommonErrors.NOT_FOUND("reinforcement not found");
                }

                const recalled = await turnHome(repositories, row, now);
                const reinforcements = base.reinforcements.map((existing) =>
                    existing.id === recalled.id ? recalled : existing
                );
                return settleBase(this.pack, repositories, { ...base, reinforcements }, now);
            },
            {
                lockAlso: ({ reinforcements }) =>
                    reinforcements.participantIds(reinforcementId, baseId),
            }
        );
    }
}
