import { isValidCount } from "../combat/army.js";
import type { ContentPack, UnitDef } from "../content/content-pack.js";
import { TrainingErrors } from "./training-errors.js";

/** Throws `UNKNOWN_UNIT` for a unit the pack doesn't have. */
export function getUnit(pack: ContentPack, unitId: string): UnitDef {
    const unit = pack.units.find((candidate) => candidate.id === unitId);

    if (!unit) {
        throw TrainingErrors.UNKNOWN_UNIT(`unknown unit "${unitId}"`);
    }

    return unit;
}

/** Throws `INVALID_COUNT` unless `count` is a positive whole number. */
export function requireValidCount(count: number) {
    if (!isValidCount(count)) {
        throw TrainingErrors.INVALID_COUNT();
    }
}
