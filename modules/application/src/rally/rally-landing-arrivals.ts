import { RALLY_LANDING_ARRIVAL_KIND, reportRallyReturned, turnAttackBack } from "@4x-engine/core";

import type { ArrivalKind } from "../arrival/arrival-kinds.js";
import { attackersOf, attackLanding } from "../march/attack-arrivals.js";
import { publishRallyRecalled } from "./rally-recalled.js";

/**
 * How a rally lands on a base (see docs/content-pack/attacking-bases.md#base-rallies): once, as
 * the attack of a march does. It lists everyone in the roster that its launch saved, and the
 * target. Until then its leader may call it back, which takes it off the list.
 */
export const rallyLandingArrivals: ArrivalKind = {
    kind: RALLY_LANDING_ARRIVAL_KIND,
    ...attackLanding,
    async end({ arrival: { id, dueAt }, bases, repositories }) {
        await repositories.attacks.take(id);
        const [rally] = await repositories.rallies.findByIds([id]);
        if (!rally) {
            return [];
        }

        // As if its leader had called it back at the landing: everybody walks home from there, if a
        // server from before landings were on the list hasn't called them back already.
        await repositories.rallies.recall(id, rally.leader.baseId, dueAt);
        publishRallyRecalled(repositories.domainEvents, rally);
        return attackersOf(bases, id).map(({ base, march }) =>
            reportRallyReturned(turnAttackBack(base, march), rally, dueAt)
        );
    },
};
