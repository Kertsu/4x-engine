import type { ContentPack, RoleEffect } from "../content/content-pack.js";
import { roleOf } from "../role/role.js";
import { PERCENT, percentOf } from "../shared/percent.js";
import { vipStatus } from "../vip/vip.js";
import type { Colony } from "./colony.js";

const MIN_TRAVEL_SPEED_PERCENT = 1;
type EffectHolder = Pick<Colony, "role" | "vipPoints">;

/** The summed percent of one effect type from all colony bonus sources. */
export function colonyEffectPercent(
    pack: ContentPack,
    colony: EffectHolder,
    type: RoleEffect["type"]
): number {
    const effects = [
        ...(roleOf(pack, colony)?.effects ?? []),
        ...(vipStatus(pack, colony).current?.effects ?? []),
    ];
    return effects.reduce((sum, effect) => sum + (effect.type === type ? effect.percent : 0), 0);
}

export function colonyTravelSpeed(
    pack: ContentPack,
    colony: EffectHolder,
    type: "transferSpeed" | "scoutSpeed",
    defaultSpeed: number
): number {
    const speedPercent = PERCENT + colonyEffectPercent(pack, colony, type);
    return percentOf(defaultSpeed, Math.max(MIN_TRAVEL_SPEED_PERCENT, speedPercent));
}
