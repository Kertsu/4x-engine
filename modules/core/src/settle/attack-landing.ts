import { mapValues } from "es-toolkit";

import type { Allied } from "../alliance/alliance.js";
import type { AttackResult, IncomingAttack } from "../attack/incoming-attack.js";
import type { Colony } from "../colony/colony.js";
import { protectedFor } from "../colony/economy.js";
import { grantsAt } from "../colony/grants.js";
import { colonyModifiers } from "../colony/modifiers.js";
import {
    resolveCombat,
    type Army,
    type GarrisonDefense,
    type LossesByOwner,
} from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { garrison } from "../garrison/garrison.js";
import { carryCapacity } from "../gather/node.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import { getRallyReplay, rallyParticipantsAt, type RallyReplays } from "../rally/rally.js";
import {
    reinforcementStatusAt,
    reinforcementSurvivors,
    withDefence,
    type Reinforcement,
} from "../reinforcement/reinforcement.js";
import { fileReport } from "../report/report.js";
import { total, type Amounts } from "../shared/amounts.js";

/**
 * Another colony's march lands, at its arrivesAt. It fights the garrison at that moment, with the
 * defender's modifiers at that moment and the attacker's snapshotted ones. Some garrison losses
 * may be wounded (see admitWounded); the rest are permanent. If the attacker wins, its survivors
 * take non-premium resources above the protected amounts, up to their carrying capacity, the
 * same share of each. Every allied deployment stationed at the host then defends too, as its own
 * owner with its survivors and send-time modifiers; each one records its losses (see withDefence).
 * Files a `colony.attacked` report dated arrivesAt. An attack under a shield, or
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

    const allies = stationedAllies(colony, attack.arrivesAt);
    const defenders: GarrisonDefense = {
        hostColonyId: colony.id,
        participants: {
            [colony.id]: {
                army: garrison(pack, colony, attack.arrivesAt),
                modifiers: colonyModifiers(pack, colony, attack.arrivesAt),
            },
            ...Object.fromEntries(
                allies.map((row) => [
                    row.senderColonyId,
                    { army: reinforcementSurvivors(row), modifiers: row.modifiers },
                ])
            ),
        },
    };
    let allyLosses: LossesByOwner = {};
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
        allyLosses = defenderLossesByOwner;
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
        allyLosses = defenderLossesByOwner;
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
    const defended = new Map(
        allies.map((row) => [
            row.id,
            withDefence(row, {
                attackId: attack.marchId,
                attackerColonyId: attack.attackerColonyId,
                at: attack.arrivesAt,
                winner: result.winner,
                lost: allyLosses[row.senderColonyId],
            }),
        ])
    );
    const reinforcements = wounded.reinforcements.map((row) => defended.get(row.id) ?? row);

    return recordLanding(
        { ...wounded, units, resources, reinforcements },
        attack,
        result,
        participants?.map(({ colonyId }) => colonyId),
        admitted,
        Object.fromEntries(
            allies.map((row) => [row.senderColonyId, allyLosses[row.senderColonyId]])
        )
    );
}

/** Allied deployments stationed at the colony when an attack lands, with survivors to fight. */
function stationedAllies(colony: Colony, at: Date): Reinforcement[] {
    return colony.reinforcements.filter(
        (row) =>
            row.hostColonyId === colony.id &&
            reinforcementStatusAt(row, at) === "stationed" &&
            Object.keys(reinforcementSurvivors(row)).length > 0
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
    wounded: Army = {},
    allyLosses: LossesByOwner = {}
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
            ...(Object.keys(allyLosses).length > 0 && { allyLosses }),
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
