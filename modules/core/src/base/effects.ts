import type { ContentPack, RoleEffect } from "../content/content-pack.js";
import { roleOf } from "../role/role.js";
import { PERCENT, percentOf } from "../shared/percent.js";
import { vipStatus } from "../vip/vip.js";
import type { Base } from "./base.js";

const MIN_TRAVEL_SPEED_PERCENT = 1;
type EffectHolder = Pick<Base, "role" | "vipPoints">;

/** The summed percent of one effect type from all base bonus sources. */
export function baseEffectPercent(
    pack: ContentPack,
    base: EffectHolder,
    type: RoleEffect["type"]
): number {
    const effects = [
        ...(roleOf(pack, base)?.effects ?? []),
        ...(vipStatus(pack, base).current?.effects ?? []),
    ];
    return effects.reduce((sum, effect) => sum + (effect.type === type ? effect.percent : 0), 0);
}

export function baseTravelSpeed(
    pack: ContentPack,
    base: EffectHolder,
    type: "transferSpeed" | "scoutSpeed",
    defaultSpeed: number
): number {
    const speedPercent = PERCENT + baseEffectPercent(pack, base, type);
    return percentOf(defaultSpeed, Math.max(MIN_TRAVEL_SPEED_PERCENT, speedPercent));
}
