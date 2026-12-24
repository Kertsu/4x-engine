import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { replaceMarch, unresolvedMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import type { March } from "../march/march.js";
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

/** How an attack on a base ended, as the bases in it hear of it. */
export type LandedAttack = {
    /** The defender with the fight in it (see SettleInputs.landing). */
    target: Base;
    result: AttackResult;
    /** Every base whose march landed: the attacker, or everyone in the rally. */
    attackerBaseIds: ReadonlyArray<string>;
};

/**
 * What the landing of an attack means for one of the bases in it, settled to the landing. The
 * defender only drops the attack, the march of each attacker gets its result, and an ally's troops
 * there get their fight, with a `garrison.fought` report, unless they have it already.
 */
export function attackLandedAt(
    pack: ContentPack,
    base: Base,
    attackId: string,
    { target, result, attackerBaseIds }: LandedAttack
): Base {
    if (base.id === target.id) {
        return { ...base, incoming: base.incoming.filter(({ marchId }) => marchId !== attackId) };
    }

    const march = unresolvedMarch(base, attackId);
    const landed = march
        ? attackLanded(
              pack,
              withRoster(base, march, attackerBaseIds),
              march.id,
              attackResultFor(result, base.id)
          )
        : base;
    return target.reinforcements
        .filter((row) => row.senderBaseId === base.id)
        .reduce((ally, hosted) => {
            const fight = hosted.defences.find((defence) => defence.attackId === attackId);
            const own = ally.reinforcements.find((row) => row.id === hosted.id);
            if (!fight || !own || own.defences.some((defence) => defence.attackId === attackId)) {
                return ally;
            }
            const reinforcements = ally.reinforcements.map((row) => (row === own ? hosted : row));
            return garrisonFought({ ...ally, reinforcements }, hosted, fight);
        }, landed);
}

/** The march of a rally notes who landed with it, whom the report of its return names. */
function withRoster(base: Base, march: March, attackerBaseIds: ReadonlyArray<string>): Base {
    return march.rally
        ? replaceMarch(base, {
              ...march,
              rally: { ...march.rally, participantBaseIds: [...attackerBaseIds] },
          })
        : base;
}

/**
 * Sends a march that can't land home from the target at `arrivesAt`, with every unit it left with
 * and nothing else. It is there at `returnsAt`, as after a fight.
 */
export function turnAttackBack(attacker: Base, march: March): Base {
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
