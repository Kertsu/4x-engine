import type { BaseEffect, ContentPack } from "../content/content-pack.js";
import { currentResearchLevels } from "../research/research.js";
import { roleOf } from "../role/role.js";
import { PERCENT, percentOf } from "../shared/percent.js";
import { vipStatus } from "../vip/vip.js";
import type { Base } from "./base.js";
import { currentBuildingLevels } from "./economy.js";

const MIN_TRAVEL_SPEED_PERCENT = 1;
type EffectHolder = Pick<Base, "buildings" | "research" | "role" | "vipPoints">;

/**
 * Every effect the base has now: its role's, its VIP level's, and those of each building's
 * current level (once per built copy) and each research's current level. Pass a base settled to
 * the moment that matters, so levels finished by then count.
 */
export function baseEffects(pack: ContentPack, base: EffectHolder): Array<BaseEffect> {
    return [
        ...(roleOf(pack, base)?.effects ?? []),
        ...(vipStatus(pack, base).current?.effects ?? []),
        ...currentBuildingLevels(pack, base.buildings).flatMap((level) => level.effects),
        ...currentResearchLevels(pack, base.research).flatMap((level) => level.effects),
    ];
}

/**
 * The summed percent of one effect type from all of the base's sources (see baseEffects). An
 * effect limited to a resource counts only when `resourceId` is that resource.
 */
export function baseEffectPercent(
    pack: ContentPack,
    base: EffectHolder,
    type: BaseEffect["type"],
    resourceId?: string
): number {
    return baseEffects(pack, base).reduce(
        (sum, effect) =>
            sum + (effect.type === type && appliesTo(effect, resourceId) ? effect.percent : 0),
        0
    );
}

function appliesTo(effect: BaseEffect, resourceId: string | undefined): boolean {
    const resource = "resource" in effect ? effect.resource : undefined;
    return resource === undefined || resource === resourceId;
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
