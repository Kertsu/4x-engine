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

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { toScoutView, type ScoutView } from "./scout-view.js";

export class ScoutService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Lists only the owner's outgoing scouts still away. Throws `NOT_FOUND` for an unowned base. */
    list(accountId: string, baseId: string): Promise<{ scouts: Array<ScoutView> }> {
        return this.unitOfWork.run(async ({ bases, scouts }) => {
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const outgoing = await scouts.outgoing(base.id, this.clock.now());
            return { scouts: outgoing.map(toScoutView) };
        });
    }

    /** Saves a scout with its sender's debit. Throws `NOT_FOUND` or what `startScout` throws. */
    send(accountId: string, baseId: string, targetId: string): Promise<BaseView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            baseId,
            async (sender, now, repositories, allianceId) => {
                const target = await repositories.bases.findById(targetId);
                const allied =
                    allianceId !== null &&
                    (await repositories.alliances.allianceOf(targetId)) === allianceId;
                const outgoing = await repositories.scouts.outgoing(sender.id, now);
                const sent = startScout(
                    this.pack,
                    sender,
                    {
                        id: randomUUID(),
                        target: target && (await settleBase(this.pack, repositories, target, now)),
                        allied,
                        scouts: outgoing,
                    },
                    now
                );
                await repositories.scouts.insert(sent.scout);
                repositories.domainEvents.publish("scout.dispatched", {
                    scoutId: sent.scout.id,
                    baseId: sender.id,
                    targetBaseId: sent.scout.targetBaseId,
                    arrivesAt: sent.scout.arrivesAt,
                });
                return sent.base;
            },
            { lockAlso: [targetId] }
        );
    }

    /** Throws `NOT_FOUND` for a foreign base or scout and `SCOUT_NOT_RECALLABLE` after turnaround. */
    recall(accountId: string, baseId: string, scoutId: string): Promise<BaseView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            baseId,
            async (sender, now, { scouts, domainEvents }) => {
                const scout = await getSentScout(scouts, scoutId, sender.id);
                await scouts.recall(recallScout(scout, now));
                domainEvents.publish("scout.recalled", { scoutId, baseId: sender.id });
                return sender;
            },
            {
                lockAlso: async ({ scouts }, senderId) => {
                    const scout = await getSentScout(scouts, scoutId, senderId);
                    return [scout.targetBaseId];
                },
            }
        );
    }
}

async function getSentScout(scouts: ScoutRepository, scoutId: string, senderBaseId: string) {
    const scout = await scouts.findById(scoutId);
    if (!scout || scout.senderBaseId !== senderBaseId) {
        throw CommonErrors.NOT_FOUND("scout not found");
    }
    return scout;
}
