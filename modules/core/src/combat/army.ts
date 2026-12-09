import type { ContentPack } from "../content/content-pack.js";
import { TrainingErrors } from "../training/training-errors.js";
import { CombatErrors } from "./combat-errors.js";
import type { Army } from "./combat.js";

/** Whether `count` is a positive whole number, as every count a player sends must be. */
export function isValidCount(count: number): boolean {
    return Number.isInteger(count) && count >= 1;
}

/**
 * Throws `UNKNOWN_UNIT` for a unit the pack doesn't have, `INVALID_COUNT` for a count that is not
 * a positive whole number, and `UNIT_CANNOT_FIGHT` for a unit without combat stats.
 */
export function requireValidArmy(pack: ContentPack, army: Army) {
    for (const [unitId, count] of Object.entries(army)) {
        const unit = pack.units.find((candidate) => candidate.id === unitId);

        if (!unit) {
            throw TrainingErrors.UNKNOWN_UNIT(`unknown unit "${unitId}"`);
        }
        if (!isValidCount(count)) {
            throw CombatErrors.INVALID_COUNT(`invalid count for "${unitId}"`);
        }
        if (!unit.stats) {
            throw CombatErrors.UNIT_CANNOT_FIGHT(`unit "${unitId}" has no combat stats`);
        }
    }
}
