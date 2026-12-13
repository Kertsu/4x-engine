import type { Colony } from "../colony/colony.js";
import { currentBuildingLevels } from "../colony/economy.js";
import type { Army, LossesByOwner } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { total } from "../shared/amounts.js";
import { PERCENT, percentOf } from "../shared/percent.js";

/** A colony's hospital: summed over every building's current level. */
export type Hospital = { capacity: number; woundedPercent: number };

/** What admitting wounded gave: the colony with them in its hospital, and who was admitted. */
export type Admission = { colony: Colony; admitted: Army };

/** The colony's hospital from its current building levels: summed capacity and wounded percent. */
export function hospitalFor(pack: ContentPack, buildings: Record<string, number>): Hospital {
    let capacity = 0;
    let woundedPercent = 0;

    for (const level of currentBuildingLevels(pack, buildings)) {
        capacity += level.hospital?.capacity ?? 0;
        woundedPercent += level.hospital?.woundedPercent ?? 0;
    }

    return { capacity, woundedPercent: Math.min(PERCENT, woundedPercent) };
}

/** Units taking hospital room: the wounded plus those being healed. */
export function hospitalUsed(colony: Pick<Colony, "wounded" | "healQueue">): number {
    const healing = colony.healQueue.reduce((sum, job) => sum + job.count, 0);

    return total(colony.wounded) + healing;
}

/**
 * Some of the colony's combat `losses` become wounded instead of dying: `woundedPercent` % of
 * each unit's losses, rounded down, while the hospital has room, unit ids in sorted order. The
 * rest die. Returns the colony and the units it admitted.
 */
export function admitWounded(pack: ContentPack, colony: Colony, losses: Army): Admission {
    const { capacity, woundedPercent } = hospitalFor(pack, colony.buildings);
    let room = Math.max(0, capacity - hospitalUsed(colony));
    const wounded = { ...colony.wounded };
    const admitted: Army = {};

    for (const unitId of Object.keys(losses).toSorted()) {
        const count = Math.min(room, Math.floor(percentOf(losses[unitId], woundedPercent)));

        if (count > 0) {
            wounded[unitId] = (wounded[unitId] ?? 0) + count;
            admitted[unitId] = count;
            room -= count;
        }
    }

    return { colony: { ...colony, wounded }, admitted };
}

/** Admits losses for the supplied owners only, using each colony's current hospital. */
export function admitWoundedByOwner(
    pack: ContentPack,
    colonies: ReadonlyArray<Colony>,
    lossesByOwner: Readonly<LossesByOwner>
): Record<string, Admission> {
    return Object.fromEntries(
        colonies
            .filter((colony) => Object.hasOwn(lossesByOwner, colony.id))
            .map((colony) => [colony.id, admitWounded(pack, colony, lossesByOwner[colony.id])])
    );
}

/** A report's `wounded` field, left out when none were wounded so reports without it stay as they were. */
export function woundedField(wounded: Army): { wounded?: Army } {
    return Object.keys(wounded).length > 0 ? { wounded } : {};
}
