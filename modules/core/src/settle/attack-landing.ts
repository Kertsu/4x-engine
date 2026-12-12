import { mapValues } from "es-toolkit";

import type { Allied } from "../alliance/alliance.js";
import type { AttackResult, IncomingAttack } from "../attack/incoming-attack.js";
import type { Colony } from "../colony/colony.js";
import { protectedFor } from "../colony/economy.js";
import { grantsAt } from "../colony/grants.js";
import { colonyModifiers } from "../colony/modifiers.js";
import { resolveCombat, type Army, type GarrisonDefense } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { garrison } from "../garrison/garrison.js";
import { carryCapacity } from "../gather/node.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import { getRallyReplay, rallyParticipantsAt, type RallyReplays } from "../rally/rally.js";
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
    allied: Allied,
    rallies: RallyReplays | undefined
): Colony {
    const attack = colony.incoming.find((incoming) => incoming.marchId === marchId)!;
    if ("rallyId" in attack && !rallies) {
        throw new Error(`missing rally replay for attack ${attack.rallyId}`);
    }
    const participants =
        "rallyId" in attack && rallies
            ? rallyParticipantsAt(
                  getRallyReplay(rallies, attack.rallyId),
                  rallies.memberships,
                  attack.arrivesAt
              )
            : undefined;
    if (participants?.length === 0) {
        return withResult(colony, attack, { outcome: "recalled" });
    }

    const isAllied = allied(attack.attackerColonyId, colony.id, attack.arrivesAt);
    if (isAllied || grantsAt(pack, colony, attack.arrivesAt).shield > 0) {
        return recordLanding(
            colony,
            attack,
            { outcome: "no-target" },
            participants?.map(({ colonyId }) => colonyId)
        );
    }

    const defenders: GarrisonDefense = {
        hostColonyId: colony.id,
        participants: {
            [colony.id]: {
                army: garrison(pack, colony, attack.arrivesAt),
                modifiers: colonyModifiers(pack, colony, attack.arrivesAt),
            },
        },
    };
    const resources = { ...colony.resources };
    let result: Extract<AttackResult, { outcome: "fought" }>;
    if (participants) {
        const { attackerLossesByOwner, defenderLossesByOwner, ...fight } = resolveCombat(
            pack,
            {
                leaderColonyId: attack.attackerColonyId,
                participants: Object.fromEntries(
                    participants.map((owner) => [owner.colonyId, owner])
                ),
            },
            defenders
        );
        const loads = Object.fromEntries(
            participants.map((owner) => [
                owner.colonyId,
                survivingLoad(pack, owner, attackerLossesByOwner[owner.colonyId]),
            ])
        );
        const capacity = total(loads);
        const loot = fight.winner === "attacker" ? plunder(pack, colony, capacity, resources) : {};
        const shares = splitLoot(loot, loads, capacity, attack.attackerColonyId);
        const attackerResults = Object.fromEntries(
            participants.map(({ colonyId }) => [
                colonyId,
                { attackerLosses: attackerLossesByOwner[colonyId], loot: shares[colonyId] },
            ])
        );
        result = {
            outcome: "fought",
            ...fight,
            defenderLosses: defenderLossesByOwner[colony.id],
            loot,
            attackerResults,
        };
    } else if (!("rallyId" in attack)) {
        const { defenderLossesByOwner, ...fight } = resolveCombat(pack, attack.army, defenders, {
            attacker: attack.modifiers,
        });
        const capacity = survivingLoad(pack, attack, fight.attackerLosses);
        const loot = fight.winner === "attacker" ? plunder(pack, colony, capacity, resources) : {};
        result = {
            outcome: "fought",
            ...fight,
            defenderLosses: defenderLossesByOwner[colony.id],
            loot,
        };
    } else {
        throw new Error(`missing rally replay for attack ${attack.rallyId}`);
    }

    const units = { ...colony.units };
    for (const [unitId, count] of Object.entries(result.defenderLosses)) {
        units[unitId] -= count;
    }

    const { colony: wounded, admitted } = admitWounded(pack, colony, result.defenderLosses);

    return recordLanding(
        { ...wounded, units, resources },
        attack,
        result,
        participants?.map(({ colonyId }) => colonyId),
        admitted
    );
}

function survivingLoad(
    pack: ContentPack,
    owner: { army: Army; loadPercent: number },
    losses: Army
): number {
    const survivors = mapValues(owner.army, (count, unitId) => count - (losses[unitId] ?? 0));
    return carryCapacity(pack, survivors, owner.loadPercent);
}

function splitLoot(
    loot: Amounts,
    loads: Amounts,
    capacity: number,
    leaderId: string
): Record<string, Amounts> {
    const leaderLoot = { ...loot };
    const shares: Record<string, Amounts> = { [leaderId]: leaderLoot };
    for (const [colonyId, load] of Object.entries(loads)) {
        if (colonyId === leaderId) {
            continue;
        }
        const share: Amounts = {};
        for (const [resourceId, amount] of Object.entries(loot)) {
            const taken = Math.floor((amount * load) / capacity);
            if (taken > 0) {
                share[resourceId] = taken;
                leaderLoot[resourceId] -= taken;
                if (leaderLoot[resourceId] === 0) {
                    delete leaderLoot[resourceId];
                }
            }
        }
        shares[colonyId] = share;
    }
    return shares;
}

/**
 * Takes the attacker's loot out of `resources`: the same share of each non-premium resource above
 * the protected amounts, up to what the attacker's survivors can carry. Returns what was taken.
 */
function plunder(pack: ContentPack, colony: Colony, capacity: number, resources: Amounts): Amounts {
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
    result: AttackResult,
    participantColonyIds?: string[],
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
            lost: result.outcome === "fought" ? (result.loot ?? {}) : {},
            ...("rallyId" in attack && { rallyId: attack.rallyId, participantColonyIds }),
            ...woundedField(wounded),
        },
    });

    return withResult({ ...colony, reports }, attack, result);
}

function withResult(colony: Colony, attack: IncomingAttack, result: AttackResult): Colony {
    return {
        ...colony,
        incoming: colony.incoming.map((incoming) =>
            incoming === attack ? { ...attack, result } : incoming
        ),
    };
}
