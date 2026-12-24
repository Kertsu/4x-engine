import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    recallScout,
    scoutArrival,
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

    /**
     * Sends a scout with its sender's debit, and puts its landing on the list of arrivals in the
     * same transaction. Both bases are locked, so neither can be saved past an arrival that isn't
     * published yet. Throws `NOT_FOUND` or what `startScout` throws.
     */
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
                await repositories.arrivals.add(scoutArrival(sent.scout));
                return sent.base;
            },
            { lockAlso: [targetId] }
        );
    }

    /**
     * Turns a scout around on its way and takes its landing off the list. Throws `NOT_FOUND` for a
     * foreign base or scout, and `SCOUT_NOT_RECALLABLE` once it has turned around or its landing
     * was processed, also when this server's clock is behind that.
     */
    recall(accountId: string, baseId: string, scoutId: string): Promise<BaseView> {
        return this.commands.runWithCurrentAlliance(
            accountId,
            baseId,
            async (sender, now, { arrivals, scouts }) => {
                const scout = await getSentScout(scouts, scoutId, sender.id);
                // A landing saved both bases up to it, so `now` is no earlier, whatever the clock says.
                await scouts.recall(recallScout(scout, now));
                await arrivals.remove(scout.id);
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
