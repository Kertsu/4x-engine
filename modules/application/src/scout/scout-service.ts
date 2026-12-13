import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    recallScout,
    startScout,
    type Clock,
    type ContentPack,
    type ScoutRepository,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import type { ColonyView } from "../colony/colony-view.js";
import { toScoutView, type ScoutView } from "./scout-view.js";

export class ScoutService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Lists only the owner's outgoing scouts still away. Throws `NOT_FOUND` for an unowned colony. */
    list(accountId: string, colonyId: string): Promise<{ scouts: Array<ScoutView> }> {
        return this.unitOfWork.run(async ({ colonies, scouts }) => {
            const colony = requireOwnedColony(await colonies.findIdentity(colonyId), accountId);
            const outgoing = await scouts.outgoing(colony.id, this.clock.now());
            return { scouts: outgoing.map(toScoutView) };
        });
    }

    /** Publishes a scout with its sender's debit. Throws `NOT_FOUND` or what `startScout` throws. */
    send(accountId: string, colonyId: string, targetId: string): Promise<ColonyView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            colonyId,
            async (sender, now, repositories, allianceId) => {
                const target = await repositories.colonies.findById(targetId);
                const allied =
                    allianceId !== null &&
                    (await repositories.alliances.allianceOf(targetId)) === allianceId;
                const outgoing = await repositories.scouts.outgoing(sender.id, now);
                const sent = startScout(
                    this.pack,
                    sender,
                    {
                        id: randomUUID(),
                        target:
                            target && (await settleColony(this.pack, repositories, target, now)),
                        allied,
                        scouts: outgoing,
                    },
                    now
                );
                await repositories.scouts.insert(sent.scout);
                return sent.colony;
            },
            { lockAlso: [targetId] }
        );
    }

    /** Throws `NOT_FOUND` for a foreign colony or scout and `SCOUT_NOT_RECALLABLE` after turnaround. */
    recall(accountId: string, colonyId: string, scoutId: string): Promise<ColonyView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            colonyId,
            async (sender, now, { scouts }) => {
                const scout = await getSentScout(scouts, scoutId, sender.id);
                await scouts.recall(recallScout(scout, now));
                return sender;
            },
            {
                lockAlso: async ({ scouts }, senderId) => {
                    const scout = await getSentScout(scouts, scoutId, senderId);
                    return [scout.targetColonyId];
                },
            }
        );
    }
}

async function getSentScout(scouts: ScoutRepository, scoutId: string, senderColonyId: string) {
    const scout = await scouts.findById(scoutId);
    if (!scout || scout.senderColonyId !== senderColonyId) {
        throw CommonErrors.NOT_FOUND("scout not found");
    }
    return scout;
}
