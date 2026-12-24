import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { replaceMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import { attackLanded } from "../settle/march-completions.js";
import { garrisonFought } from "../settle/reinforcement-returns.js";
import { attackResultFor, type AttackResult, type SoloBaseAttack } from "./incoming-attack.js";

/** The kind of a march's attack on a base on the scheduled list. */
export const ATTACK_ARRIVAL_KIND = "attack";

/** The place of a march's attack on `targetBaseId` on the scheduled list, with the march's id. */
export function attackArrival(
    targetBaseId: string,
    { marchId, attackerBaseId, arrivesAt }: SoloBaseAttack
): ScheduledArrival {
    return scheduleArrival({
        id: marchId,
        kind: ATTACK_ARRIVAL_KIND,
        stage: "base",
        dueAt: arrivesAt,
        baseIds: [attackerBaseId, targetBaseId],
        point: null,
        detailId: marchId,
    });
}

/**
 * What the landing of a march's attack means for one of the bases in it, settled to the landing.
 * `target` is the defender with the fight in it (see SettleInputs.landing), and `result` how it
 * ended. The defender only drops the attack, the attacker's march gets the result, and an ally's
 * troops there get their fight, with a `garrison.fought` report, unless they have it already.
 */
export function attackLandedAt(
    pack: ContentPack,
    base: Base,
    marchId: string,
    { target, result }: { target: Base; result: AttackResult }
): Base {
    if (base.id === target.id) {
        return { ...base, incoming: base.incoming.filter((attack) => attack.marchId !== marchId) };
    }

    const landed = hasUnresolvedMarch(base, marchId)
        ? attackLanded(pack, base, marchId, attackResultFor(result, base.id))
        : base;
    return target.reinforcements
        .filter((row) => row.senderBaseId === base.id)
        .reduce((ally, hosted) => {
            const fight = hosted.defences.find((defence) => defence.attackId === marchId);
            const own = ally.reinforcements.find((row) => row.id === hosted.id);
            if (!fight || !own || own.defences.some((defence) => defence.attackId === marchId)) {
                return ally;
            }
            const reinforcements = ally.reinforcements.map((row) => (row === own ? hosted : row));
            return garrisonFought({ ...ally, reinforcements }, hosted, fight);
        }, landed);
}

/**
 * Sends a march that can't land home from the target at `arrivesAt`, with every unit it left with
 * and nothing else. It is there at `returnsAt`, as after a fight.
 */
export function turnAttackBack(attacker: Base, marchId: string): Base {
    const march = attacker.marches.find(({ id }) => id === marchId)!;
    return replaceMarch(attacker, { ...march, result: { outcome: "recalled" } });
}

/** Tells the attacker or the target that a march turned back instead of landing, at `at`. */
export function reportAttackReturned(
    base: Base,
    attack: { marchId: string; attackerBaseId: string; targetBaseId: string },
    at: Date
): Base {
    const { marchId, attackerBaseId, targetBaseId } = attack;
    const reports = fileReport(base.reports, {
        // Not the march's own id: the attacker's report of the march coming home has that.
        id: `${marchId}:returned`,
        type: "attack.returned",
        at,
        profileBaseIds: [attackerBaseId, targetBaseId],
        payload: { marchId, attackerBaseId, targetBaseId },
    });
    return { ...base, reports };
}

/** Whether the base has the march, and it has no result yet. */
export function hasUnresolvedMarch(base: Pick<Base, "marches">, marchId: string): boolean {
    return base.marches.some((march) => march.id === marchId && !march.result);
}
