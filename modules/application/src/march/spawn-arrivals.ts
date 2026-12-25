import {
    landAtSpawn,
    marchLanded,
    reportMarchReturned,
    SPAWN_MARCH_ARRIVAL_KIND,
    turnAttackBack,
    type Base,
    type SpawnAttack,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";
import { attackersOf } from "./attack-arrivals.js";

/**
 * How a march reaches a spawn (see docs/content-pack/map-encounters-marches.md#at-the-spawn): it
 * lists its base and the spawn's point on its map, so one arrival at a spawn comes after the other,
 * and each one's result is saved together with what it leaves of the spawn.
 */
export const spawnMarchArrivals: ArrivalKind = {
    kind: SPAWN_MARCH_ARRIVAL_KIND,
    async apply(context) {
        const [marcher] = attackersOf(context.bases, context.arrival.id);
        // A server from before hunts were on the list called it back.
        if (!marcher) {
            return [];
        }

        const { base, march } = marcher;
        const { army, modifiers } = march;
        return reachSpawn(context, march.spawnId!, {
            leaderBaseId: null,
            attackers: [{ baseId: base.id, army, modifiers }],
        });
    },
    async end({ arrival: { id, dueAt }, bases }) {
        return attackersOf(bases, id).map(({ base, march }) =>
            reportMarchReturned(turnAttackBack(base, march), march, dueAt)
        );
    },
};

/**
 * Lets `attack` land at the spawn: saves the spawn, and returns the bases in it with their results.
 * The arrival's point is locked, as its bases are. What was under way when hunts came onto the list
 * has none: it finds the spawn up, and leaves it so.
 */
export async function reachSpawn(
    { pack, arrival, bases, repositories }: ArrivalContext,
    spawnId: string,
    attack: SpawnAttack
): Promise<Array<Base>> {
    const { point } = arrival;
    const { results, state } = landAtSpawn(
        pack,
        spawnId,
        point && (await repositories.mapPoints.find(point)),
        attack,
        arrival.dueAt
    );
    if (point && state) {
        await repositories.mapPoints.save(point, state);
    }

    const baseIds = attack.attackers.map(({ baseId }) => baseId);
    return attackersOf(bases, arrival.id).map(({ base, march }) =>
        marchLanded(pack, base, march, results.get(base.id)!, baseIds)
    );
}
