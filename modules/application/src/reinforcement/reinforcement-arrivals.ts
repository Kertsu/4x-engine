import {
    alliedBy,
    landReinforcement,
    recallReinforcement,
    REINFORCEMENT_ARRIVAL_KIND,
    reportReinforcementReturned,
    type Base,
    type RecalledReinforcement,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { settleBase } from "../base/base-settlement.js";

/**
 * How troops reach the ally they were sent to (see docs/content-pack/reinforcements.md#arriving):
 * they are stationed, or turn back when the two aren't allied any more. It lists both bases, so
 * nothing else says who is involved. What lands at the host at the same instant and is still
 * settled lazily has met the troops by then: the settle to that instant counts them.
 */
export const reinforcementArrivals: ArrivalKind = {
    kind: REINFORCEMENT_ARRIVAL_KIND,
    async apply(context) {
        const { arrival, repositories } = context;
        const row = await repositories.reinforcements.findById(arrival.id);
        if (!row) {
            throw new Error(`the reinforcement of arrival ${arrival.id} is gone`);
        }

        const memberships = await repositories.alliances.memberships([
            row.senderBaseId,
            row.hostBaseId,
        ]);
        const landed = landReinforcement(row, alliedBy(memberships));
        if (landed.recall && !row.recall) {
            return turnBack(context, { ...landed, recall: landed.recall });
        }
        if (landed.arrived) {
            await repositories.reinforcements.arrive(row.id);
        }
        return [];
    },
    async end(context) {
        const { arrival, repositories } = context;
        const row = await repositories.reinforcements.findById(arrival.id);
        // Gone or on its way home already: nobody is left to turn back, and its bases must be free.
        if (!row || row.recall) {
            return [];
        }

        const recalled = recallReinforcement(row, arrival.dueAt);
        const bases = await turnBack(context, recalled);
        return bases.map((base) => reportReinforcementReturned(base, recalled));
    },
};

/**
 * Saves that the troops turned back when they arrived, and settles their bases again with that. As
 * the context has them, they were settled as if the troops had been stationed: those would have
 * fought in an attack that lands at the same instant.
 */
async function turnBack(
    { pack, arrival, bases, repositories }: ArrivalContext,
    recalled: RecalledReinforcement
): Promise<Array<Base>> {
    await repositories.reinforcements.recall(recalled);

    const settled: Array<Base> = [];
    for (const baseId of bases.keys()) {
        const base = await repositories.bases.findById(baseId);
        settled.push(await settleBase(pack, repositories, base!, arrival.dueAt));
    }
    return settled;
}
