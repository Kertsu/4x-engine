import {
    RALLY_LANDING_ARRIVAL_KIND,
    rallyLandingParticipants,
    reportRallyReturned,
    SPAWN_RALLY_LANDING_ARRIVAL_KIND,
    turnAttackBack,
    type Base,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { attackersOf, attackLanding } from "../march/attack-arrivals.js";
import { reachSpawn } from "../march/spawn-arrivals.js";
import { publishRallyRecalled } from "./rally-recalled.js";

/**
 * How a rally lands on a base (see docs/content-pack/attacking-bases.md#base-rallies): once, as
 * the attack of a march does. It lists everyone in the roster that its launch saved, and the
 * target. Until then its leader may call it back, which takes it off the list.
 */
export const rallyLandingArrivals: ArrivalKind = {
    kind: RALLY_LANDING_ARRIVAL_KIND,
    ...attackLanding,
    async end(context) {
        await context.repositories.attacks.take(context.arrival.id);
        return endLanding(context);
    },
};

/**
 * The same at a spawn (see docs/content-pack/map-encounters-marches.md#at-the-spawn), whose point
 * it lists instead of a target. They fight together, and one win empties the spawn once.
 */
export const spawnRallyLandingArrivals: ArrivalKind = {
    kind: SPAWN_RALLY_LANDING_ARRIVAL_KIND,
    async apply(context) {
        const { id } = context.arrival;
        const [rally] = await context.repositories.rallies.findByIds([id]);
        if (!rally || !("spawnId" in rally.target)) {
            throw new Error(`the rally of arrival ${id} is gone`);
        }

        const attackers = rallyLandingParticipants(rally);
        // A server from before such landings were on the list called it back.
        if (attackers.length === 0) {
            return [];
        }
        const { leader, target } = rally;
        return reachSpawn(context, target.spawnId, { leaderBaseId: leader.baseId, attackers });
    },
    end: endLanding,
};

/**
 * Ends a landing as if the rally's leader had called it back then: everybody walks home from the
 * target, unless a server from before such landings were on the list has called them back already.
 */
async function endLanding({
    arrival: { id, dueAt },
    bases,
    repositories,
}: ArrivalContext): Promise<Array<Base>> {
    const [rally] = await repositories.rallies.findByIds([id]);
    if (!rally) {
        return [];
    }

    await repositories.rallies.recall(id, rally.leader.baseId, dueAt);
    publishRallyRecalled(repositories.domainEvents, rally);
    return attackersOf(bases, id).map(({ base, march }) =>
        reportRallyReturned(turnAttackBack(base, march), rally, dueAt)
    );
}
