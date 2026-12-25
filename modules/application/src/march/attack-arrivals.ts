import {
    ATTACK_ARRIVAL_KIND,
    attackLandedAt,
    reportAttackReturned,
    turnAttackBack,
    unresolvedMarch,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";

/**
 * What an attack on a base does when it lands, a march's or a rally's (see
 * docs/content-pack/attacking-bases.md#when-it-lands). Its arrival lists the target and whoever
 * attacks, and involves every ally with troops stationed there too: so one transaction saves the
 * defender, the result of each march, each ally's losses and every report. The fight itself is part
 * of the target's settle to that instant (see ArrivalContext.bases).
 */
export const attackLanding: Pick<ArrivalKind, "otherBaseIds" | "apply"> = {
    otherBaseIds: ({ id }, { attacks }) => attacks.defendingAllyIds(id),
    async apply({ pack, arrival: { id, baseIds }, bases, repositories }) {
        const attack = await repositories.attacks.take(id);
        if (!attack) {
            if (attackersOf(bases, id).length > 0) {
                throw new Error(`the attack of arrival ${id} is gone`);
            }
            // A server from before such attacks were on the list called it back.
            return [];
        }

        const target = bases.get(attack.targetBaseId)!;
        const landed = target.incoming.find(({ marchId }) => marchId === id);
        // Or such a server has landed it, with an arrival of the same instant.
        const result = landed?.result ?? attack.result;
        if (!result) {
            throw new Error(`the attack of arrival ${id} didn't land`);
        }
        const attackerBaseIds = baseIds.filter((baseId) => baseId !== target.id);
        return [...bases.values()].map((base) =>
            attackLandedAt(pack, base, id, { target, result, attackerBaseIds })
        );
    },
};

/** The attack of one march. It lists the attacker and the target. */
export const attackArrivals: ArrivalKind = {
    kind: ATTACK_ARRIVAL_KIND,
    ...attackLanding,
    // Whoever has troops at a base is involved in all that lands there, also a rally.
    involvedAt: async (baseIds, { reinforcements }) => ({
        baseIds: await reinforcements.hostsOf(baseIds),
    }),
    async end({ arrival: { id, dueAt }, bases, repositories }) {
        await repositories.attacks.take(id);
        const [attacker] = attackersOf(bases, id);
        // It has turned back already: nobody is left to send home, and its bases must be free.
        if (!attacker) {
            return [];
        }

        const targetBaseId = attacker.march.targetBaseId!;
        const attack = { marchId: id, attackerBaseId: attacker.base.id, targetBaseId };
        return [turnAttackBack(attacker.base, attacker.march), bases.get(targetBaseId)!].map(
            (base) => reportAttackReturned(base, attack, dueAt)
        );
    },
};

/** The bases whose march in this attack has no result yet, each with that march. */
export function attackersOf(bases: ArrivalContext["bases"], attackId: string) {
    return [...bases.values()].flatMap((base) => {
        const march = unresolvedMarch(base, attackId);
        return march ? [{ base, march }] : [];
    });
}
