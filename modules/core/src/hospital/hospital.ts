import type { Base } from "../base/base.js";
import { builtLevelsOf } from "../base/economy.js";
import { scaledByEffect, type EffectHolder } from "../base/effects.js";
import type { Army, LossesByOwner } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { total } from "../shared/amounts.js";
import { PERCENT, percentOf } from "../shared/percent.js";

/** A base's hospital, from the current levels of every built instance of each building. */
export type Hospital = { capacity: number; woundedPercent: number };

/** What admitting wounded gave: the base with them in its hospital, and who was admitted. */
export type Admission = { base: Base; admitted: Army };

/**
 * The base's hospital from its current building levels. The capacities of every built instance
 * are summed, then scaled by the base's `hospitalCapacity` effects and rounded down, and never
 * below 0. The wounded percent of one building is its highest built instance's; the percents of
 * different buildings are summed and capped at 100.
 */
export function hospitalFor(pack: ContentPack, base: EffectHolder): Hospital {
    let capacity = 0;
    let woundedPercent = 0;

    for (const building of pack.buildings) {
        let highestPercent = 0;
        for (const level of builtLevelsOf(building, base.buildings)) {
            capacity += level.hospital?.capacity ?? 0;
            highestPercent = Math.max(highestPercent, level.hospital?.woundedPercent ?? 0);
        }
        woundedPercent += highestPercent;
    }

    return {
        capacity: scaledByEffect(pack, base, "hospitalCapacity", capacity),
        woundedPercent: Math.min(PERCENT, woundedPercent),
    };
}

/** Units taking hospital room: the wounded plus those being healed. */
export function hospitalUsed(base: Pick<Base, "wounded" | "healQueue">): number {
    const healing = base.healQueue.reduce((sum, job) => sum + job.count, 0);

    return total(base.wounded) + healing;
}

/**
 * Some of the base's combat `losses` become wounded instead of dying: `woundedPercent` % of
 * each unit's losses, rounded down, while the hospital has room, unit ids in sorted order. The
 * rest die. Returns the base and the units it admitted.
 */
export function admitWounded(pack: ContentPack, base: Base, losses: Army): Admission {
    const { capacity, woundedPercent } = hospitalFor(pack, base);
    let room = Math.max(0, capacity - hospitalUsed(base));
    const wounded = { ...base.wounded };
    const admitted: Army = {};

    for (const unitId of Object.keys(losses).toSorted()) {
        const count = Math.min(room, Math.floor(percentOf(losses[unitId], woundedPercent)));

        if (count > 0) {
            wounded[unitId] = (wounded[unitId] ?? 0) + count;
            admitted[unitId] = count;
            room -= count;
        }
    }

    return { base: { ...base, wounded }, admitted };
}

/** Admits losses for the supplied owners only, using each base's current hospital. */
export function admitWoundedByOwner(
    pack: ContentPack,
    bases: ReadonlyArray<Base>,
    lossesByOwner: Readonly<LossesByOwner>
): Record<string, Admission> {
    return Object.fromEntries(
        bases
            .filter((base) => Object.hasOwn(lossesByOwner, base.id))
            .map((base) => [base.id, admitWounded(pack, base, lossesByOwner[base.id])])
    );
}

/** A report's `wounded` field, left out when none were wounded so reports without it stay as they were. */
export function woundedField(wounded: Army): { wounded?: Army } {
    return Object.keys(wounded).length > 0 ? { wounded } : {};
}
