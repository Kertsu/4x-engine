import { mapValues } from "es-toolkit";

import type { Allied } from "../alliance/alliance.js";
import type { IncomingAttack } from "../attack/incoming-attack.js";
import type { Colony } from "../colony/colony.js";
import { protectedFor } from "../colony/economy.js";
import { grantsAt } from "../colony/grants.js";
import { colonyModifiers } from "../colony/modifiers.js";
import { resolveCombat, type Army, type CombatResult } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { garrison } from "../garrison/garrison.js";
import { carryCapacity } from "../gather/node.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import type { MarchResult } from "../march/march-result.js";
import { fileReport } from "../report/report.js";
import { total, type Amounts } from "../shared/amounts.js";

/**
 * Another colony's march lands, at its arrivesAt. It fights the garrison at that moment, with the
 * defender's modifiers at that moment and the attacker's snapshotted ones. Some garrison losses
 * may be wounded (see admitWounded); the rest are permanent. If the attacker wins, its survivors
 * take non-premium resources above the protected amounts, up to their carrying capacity, the
 * same share of each. Files a `colony.attacked` report dated arrivesAt. An attack under a shield, or
 * from a colony `allied` with the defender at that moment, finds `no-target` instead.
 */
export function attackLands(
    pack: ContentPack,
    colony: Colony,
    marchId: string,
    allied: Allied
): Colony {
    const attack = colony.incoming.find((incoming) => incoming.marchId === marchId)!;

    const isAllied = allied(attack.attackerColonyId, colony.id, attack.arrivesAt);
    if (isAllied || grantsAt(pack, colony, attack.arrivesAt).shield > 0) {
        return recordLanding(colony, attack, { outcome: "no-target" }, {});
    }

    const fight = resolveCombat(pack, attack.army, garrison(pack, colony, attack.arrivesAt), {
        attacker: attack.modifiers,
        defender: colonyModifiers(pack, colony, attack.arrivesAt),
    });

    const units = { ...colony.units };
    for (const [unitId, count] of Object.entries(fight.defenderLosses)) {
        units[unitId] -= count;
    }

    const resources = { ...colony.resources };
    const loot = fight.winner === "attacker" ? plunder(pack, colony, attack, fight, resources) : {};

    const { colony: wounded, admitted } = admitWounded(pack, colony, fight.defenderLosses);
    const result: MarchResult = { outcome: "fought", ...fight, loot };

    return recordLanding({ ...wounded, units, resources }, attack, result, loot, admitted);
}

/**
 * Takes the attacker's loot out of `resources`: the same share of each non-premium resource above
 * the protected amounts, up to what the attacker's survivors can carry. Returns what was taken.
 */
function plunder(
    pack: ContentPack,
    colony: Colony,
    attack: IncomingAttack,
    fight: CombatResult,
    resources: Amounts
): Amounts {
    const survivors: Army = mapValues(
        attack.army,
        (count, unitId) => count - (fight.attackerLosses[unitId] ?? 0)
    );
    const capacity = carryCapacity(pack, survivors, attack.loadPercent);
    const safe = protectedFor(pack, colony.buildings);
    const premiumIds = new Set(
        pack.resources.flatMap((resource) => (resource.premium ? [resource.id] : []))
    );
    const lootable: Amounts = {};
    for (const [resourceId, amount] of Object.entries(resources)) {
        if (!premiumIds.has(resourceId)) {
            lootable[resourceId] = Math.max(0, amount - (safe[resourceId] ?? 0));
        }
    }
    const totalLootable = total(lootable);
    const share = totalLootable > 0 ? Math.min(1, capacity / totalLootable) : 0;

    const loot: Amounts = {};
    for (const [resourceId, amount] of Object.entries(lootable)) {
        const taken = Math.floor(amount * share);
        if (taken > 0) {
            loot[resourceId] = taken;
            resources[resourceId] -= taken;
        }
    }

    return loot;
}

/** Records a landed attack's result and files the defender's `colony.attacked` report. */
function recordLanding(
    colony: Colony,
    attack: IncomingAttack,
    result: MarchResult,
    lost: Amounts,
    wounded: Army = {}
): Colony {
    const reports = fileReport(colony.reports, {
        id: attack.marchId,
        type: "colony.attacked",
        at: attack.arrivesAt,
        payload: {
            marchId: attack.marchId,
            attackerColonyId: attack.attackerColonyId,
            result,
            lost,
            ...woundedField(wounded),
        },
    });

    return {
        ...colony,
        reports,
        incoming: colony.incoming.map((incoming) =>
            incoming === attack ? { ...attack, result } : incoming
        ),
    };
}
