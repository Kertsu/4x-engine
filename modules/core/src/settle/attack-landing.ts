import { mapValues } from "es-toolkit";

import type { Allied } from "../alliance/alliance.js";
import type { AttackResult, IncomingAttack } from "../attack/incoming-attack.js";
import type { Base } from "../base/base.js";
import { protectedFor } from "../base/economy.js";
import { grantsAt } from "../base/grants.js";
import { baseModifiers } from "../base/modifiers.js";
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
import { stationedGarrisons, withDefence } from "../reinforcement/reinforcement.js";
import { fileReport } from "../report/report.js";
import { total, type Amounts } from "../shared/amounts.js";

/**
 * Another base's march lands, at its arrivesAt. It fights the garrison at that moment, with the
 * defender's modifiers at that moment and the attacker's snapshotted ones. Some garrison losses
 * may be wounded (see admitWounded); the rest are permanent. If the attacker wins, its survivors
 * take non-premium resources above the protected amounts, up to their carrying capacity, the
 * same share of each. Every allied deployment stationed at the host then defends too, as its own
 * owner with its survivors and send-time modifiers; each one records its losses (see withDefence).
 * Files a `base.attacked` report dated arrivesAt. An attack under a shield, or
 * from a base `allied` with the defender at that moment, finds `no-target` instead.
 */
export function attackLands(
    pack: ContentPack,
    base: Base,
    marchId: string,
    allied: Allied,
    rallies: RallyReplays | undefined
): Base {
    const attack = base.incoming.find((incoming) => incoming.marchId === marchId)!;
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
        return withResult(base, attack, { outcome: "recalled" });
    }

    const isAllied = allied(attack.attackerBaseId, base.id, attack.arrivesAt);
    if (isAllied || grantsAt(pack, base, attack.arrivesAt).shield > 0) {
        return recordLanding(
            base,
            attack,
            { outcome: "no-target" },
            participants?.map(({ baseId }) => baseId)
        );
    }

    const allies = stationedGarrisons(base, attack.arrivesAt);
    const defenders: GarrisonDefense = {
        hostBaseId: base.id,
        participants: {
            [base.id]: {
                army: garrison(pack, base, attack.arrivesAt),
                modifiers: baseModifiers(pack, base, attack.arrivesAt),
            },
            ...Object.fromEntries(
                allies.map(({ row, army }) => [
                    row.senderBaseId,
                    { army, modifiers: row.modifiers },
                ])
            ),
        },
    };
    let allyLosses: LossesByOwner = {};
    const resources = { ...base.resources };
    let result: Extract<AttackResult, { outcome: "fought" }>;
    if (participants) {
        const { attackerLossesByOwner, defenderLossesByOwner, ...fight } = resolveCombat(
            pack,
            {
                leaderBaseId: attack.attackerBaseId,
                participants: Object.fromEntries(
                    participants.map((owner) => [owner.baseId, owner])
                ),
            },
            defenders
        );
        const loads = Object.fromEntries(
            participants.map((owner) => [
                owner.baseId,
                survivingLoad(pack, owner, attackerLossesByOwner[owner.baseId]),
            ])
        );
        const capacity = total(loads);
        const loot = fight.winner === "attacker" ? plunder(pack, base, capacity, resources) : {};
        const shares = splitLoot(loot, loads, capacity, attack.attackerBaseId);
        const attackerResults = Object.fromEntries(
            participants.map(({ baseId }) => [
                baseId,
                { attackerLosses: attackerLossesByOwner[baseId], loot: shares[baseId] },
            ])
        );
        allyLosses = defenderLossesByOwner;
        result = {
            outcome: "fought",
            ...fight,
            defenderLosses: defenderLossesByOwner[base.id],
            loot,
            attackerResults,
        };
    } else if (!("rallyId" in attack)) {
        const { defenderLossesByOwner, ...fight } = resolveCombat(pack, attack.army, defenders, {
            attacker: attack.modifiers,
        });
        const capacity = survivingLoad(pack, attack, fight.attackerLosses);
        const loot = fight.winner === "attacker" ? plunder(pack, base, capacity, resources) : {};
        allyLosses = defenderLossesByOwner;
        result = {
            outcome: "fought",
            ...fight,
            defenderLosses: defenderLossesByOwner[base.id],
            loot,
        };
    } else {
        throw new Error(`missing rally replay for attack ${attack.rallyId}`);
    }

    const units = { ...base.units };
    for (const [unitId, count] of Object.entries(result.defenderLosses)) {
        units[unitId] -= count;
    }

    const { base: wounded, admitted } = admitWounded(pack, base, result.defenderLosses);
    const defended = new Map(
        allies.map(({ row }) => [
            row.id,
            withDefence(row, {
                attackId: attack.marchId,
                attackerBaseId: attack.attackerBaseId,
                at: attack.arrivesAt,
                winner: result.winner,
                lost: allyLosses[row.senderBaseId],
            }),
        ])
    );
    const reinforcements = wounded.reinforcements.map((row) => defended.get(row.id) ?? row);

    return recordLanding(
        { ...wounded, units, resources, reinforcements },
        attack,
        result,
        participants?.map(({ baseId }) => baseId),
        admitted,
        Object.fromEntries(
            allies.map(({ row }) => [row.senderBaseId, allyLosses[row.senderBaseId]])
        )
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
    for (const [baseId, load] of Object.entries(loads)) {
        if (baseId === leaderId) {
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
        shares[baseId] = share;
    }
    return shares;
}

/**
 * Takes the attacker's loot out of `resources`: the same share of each non-premium resource above
 * the protected amounts, up to what the attacker's survivors can carry. Returns what was taken.
 */
function plunder(pack: ContentPack, base: Base, capacity: number, resources: Amounts): Amounts {
    const safe = protectedFor(pack, base.buildings);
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

/** Records a landed attack's result and files the defender's `base.attacked` report. */
function recordLanding(
    base: Base,
    attack: IncomingAttack,
    result: AttackResult,
    participantBaseIds?: Array<string>,
    wounded: Army = {},
    allyLosses: LossesByOwner = {}
): Base {
    const reports = fileReport(base.reports, {
        id: attack.marchId,
        type: "base.attacked",
        at: attack.arrivesAt,
        profileBaseIds: [
            ...(participantBaseIds ?? [attack.attackerBaseId]),
            ...Object.keys(allyLosses),
        ],
        payload: {
            marchId: attack.marchId,
            attackerBaseId: attack.attackerBaseId,
            result,
            lost: result.outcome === "fought" ? (result.loot ?? {}) : {},
            ...("rallyId" in attack && { rallyId: attack.rallyId, participantBaseIds }),
            ...woundedField(wounded),
            ...(Object.keys(allyLosses).length > 0 && { allyLosses }),
        },
    });

    return withResult({ ...base, reports }, attack, result);
}

function withResult(base: Base, attack: IncomingAttack, result: AttackResult): Base {
    return {
        ...base,
        incoming: base.incoming.map((incoming) =>
            incoming === attack ? { ...attack, result } : incoming
        ),
    };
}
