import {
    alliedBy,
    landReinforcement,
    recallReinforcement,
    REINFORCEMENT_ARRIVAL_KIND,
    reportReinforcementReturned,
} from "@4x-engine/core";

import type { ArrivalKind } from "../arrival/arrival-kinds.js";

/**
 * How troops reach the ally they were sent to (see docs/content-pack/reinforcements.md#arriving):
 * they are stationed, or turn back when the two aren't allied any more. It lists both bases, so
 * nothing else says who is involved. What lands at the host at the same instant comes after it (see
 * ARRIVAL_STAGES in core), so it finds the troops where this leaves them.
 */
export const reinforcementArrivals: ArrivalKind = {
    kind: REINFORCEMENT_ARRIVAL_KIND,
    async apply({ arrival, repositories }) {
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
            await repositories.reinforcements.recall({ ...landed, recall: landed.recall });
        } else if (landed.arrived) {
            await repositories.reinforcements.arrive(row.id);
        }
        return [];
    },
    async end({ arrival, bases, repositories }) {
        const row = await repositories.reinforcements.findById(arrival.id);
        // Gone or on its way home already: nobody is left to turn back, and its bases must be free.
        if (!row || row.recall) {
            return [];
        }

        const recalled = recallReinforcement(row, arrival.dueAt);
        await repositories.reinforcements.recall(recalled);
        return [...bases.values()].map((base) => reportReinforcementReturned(base, recalled));
    },
};
