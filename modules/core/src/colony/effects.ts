import type { ContentPack, RoleEffect } from "../content/content-pack.js";
import { roleOf, type HasRole } from "../role/role.js";
import { PERCENT, percentOf } from "../shared/percent.js";

const MIN_TRAVEL_SPEED_PERCENT = 1;

/** The summed percent of one effect type from all colony bonus sources. */
export function colonyEffectPercent(
    pack: ContentPack,
    colony: HasRole,
    type: RoleEffect["type"]
): number {
    const effects = roleOf(pack, colony)?.effects ?? [];
    return effects.reduce((sum, effect) => sum + (effect.type === type ? effect.percent : 0), 0);
}

export function colonyTravelSpeed(
    pack: ContentPack,
    colony: HasRole,
    type: "transferSpeed" | "scoutSpeed",
    baseSpeed: number
): number {
    const speedPercent = PERCENT + colonyEffectPercent(pack, colony, type);
    return percentOf(baseSpeed, Math.max(MIN_TRAVEL_SPEED_PERCENT, speedPercent));
}
