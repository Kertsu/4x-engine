import { mapValues } from "es-toolkit";

import type { Colony } from "../colony/colony.js";
import { deductResources } from "../colony/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { percentOf } from "../shared/percent.js";
import { addSeconds } from "../shared/time.js";
import { getUnit, requireValidCount } from "../training/unit.js";
import { HealErrors } from "./hospital-errors.js";

/**
 * Starts healing `count` wounded units of one kind on a settled colony. It costs the pack's
 * `heal.costPercent` of their trainCost, rounded up, and takes `heal.timePercent` of their
 * trainSeconds, rounded up; one heal job runs at a time. They rejoin the colony when it ends.
 *
 * Throws `UNKNOWN_UNIT`, `INVALID_COUNT`, `HEAL_BUSY` while a heal job runs,
 * `INSUFFICIENT_WOUNDED`, and `INSUFFICIENT_RESOURCES`.
 */
export function startHeal(
    pack: ContentPack,
    colony: Colony,
    unitId: string,
    count: number,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const unit = getUnit(pack, unitId);

    requireValidCount(count);

    if (settled.healQueue.length > 0) {
        throw HealErrors.HEAL_BUSY();
    }

    const woundedCount = settled.wounded[unitId] ?? 0;
    if (woundedCount < count) {
        throw HealErrors.INSUFFICIENT_WOUNDED(`only ${woundedCount} ${unitId} wounded`);
    }

    const { costPercent, timePercent } = pack.colony.heal;
    const cost = mapValues(unit.trainCost, (amount) =>
        Math.ceil(percentOf(amount * count, costPercent))
    );
    const seconds = Math.ceil(percentOf(unit.trainSeconds * count, timePercent));

    const wounded = { ...settled.wounded, [unitId]: woundedCount - count };
    if (wounded[unitId] === 0) {
        delete wounded[unitId];
    }

    return {
        ...settled,
        resources: deductResources(settled.resources, cost),
        wounded,
        healQueue: [{ unitId, count, startedAt: now, endsAt: addSeconds(now, seconds) }],
    };
}
