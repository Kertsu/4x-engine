import {
    ATTACK_ARRIVAL_KIND,
    attackLandedAt,
    hasUnresolvedMarch,
    reportAttackReturned,
    turnAttackBack,
    type Base,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";

/**
 * How the attack of one march lands (see docs/content-pack/attacking-bases.md#when-it-lands). It
 * lists the attacker and the target, and involves every ally with troops stationed there too: so
 * one transaction saves the defender, the march's result, each ally's losses and every report. The
 * fight itself is part of the target's settle to that instant (see ArrivalContext.bases).
 */
export const attackArrivals: ArrivalKind = {
    kind: ATTACK_ARRIVAL_KIND,
    otherBaseIds: ({ id }, { attacks }) => attacks.defendingAllyIds(id),
    involvedAt: async (baseIds, { reinforcements }) => ({
        baseIds: await reinforcements.hostsOf(baseIds),
    }),
    async apply({ pack, arrival: { id }, bases, repositories }) {
        const attack = await repositories.attacks.take(id);
        if (!attack) {
            if (attackerOf(bases, id)) {
                throw new Error(`the attack of arrival ${id} is gone`);
            }
            // A server from before attacks were on the list called the march back.
            return [];
        }

        const target = bases.get(attack.targetBaseId)!;
        const landed = target.incoming.find(({ marchId }) => marchId === id);
        // Or such a server has landed it, with an arrival of the same instant.
        const result = landed?.result ?? attack.result;
        if (!result) {
            throw new Error(`the attack of arrival ${id} didn't land`);
        }
        return [...bases.values()].map((base) =>
            attackLandedAt(pack, base, id, { target, result })
        );
    },
    async end({ arrival: { id, dueAt }, bases, repositories }) {
        await repositories.attacks.take(id);
        const attacker = attackerOf(bases, id);
        // It has turned back already: nobody is left to send home, and its bases must be free.
        if (!attacker) {
            return [];
        }

        const { targetBaseId } = attacker.marches.find((march) => march.id === id)!;
        const attack = { marchId: id, attackerBaseId: attacker.id, targetBaseId: targetBaseId! };
        const target = bases.get(attack.targetBaseId)!;
        return [turnAttackBack(attacker, id), target].map((base) =>
            reportAttackReturned(base, attack, dueAt)
        );
    },
};

/** The base whose march it is, if that has no result yet. */
function attackerOf(bases: ArrivalContext["bases"], marchId: string): Base | undefined {
    return [...bases.values()].find((base) => hasUnresolvedMarch(base, marchId));
}
