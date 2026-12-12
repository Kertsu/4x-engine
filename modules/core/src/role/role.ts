import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack, RoleDef, RoleEffect } from "../content/content-pack.js";
import { PERCENT, percentOf } from "../shared/percent.js";

const MIN_TRAVEL_SPEED_PERCENT = 1;

/** Anything that may have picked a role: a colony, or part of one. */
export type HasRole = { role?: string | null };

export function roleOf(pack: ContentPack, holder: HasRole): RoleDef | undefined {
    return pack.roles.find((role) => role.id === holder.role);
}

/** The modifiers of the colony's role, for both attacking and defending (filtered by `when`). */
export function roleModifiers(pack: ContentPack, holder: HasRole): CombatModifier[] {
    return roleOf(pack, holder)?.modifiers ?? [];
}

/** The summed percent of the colony's role effects of one type. */
export function roleEffectPercent(
    pack: ContentPack,
    holder: HasRole,
    type: RoleEffect["type"]
): number {
    return (roleOf(pack, holder)?.effects ?? [])
        .filter((effect) => effect.type === type)
        .reduce((sum, effect) => sum + effect.percent, 0);
}

/** The summed `load` effect percent of the colony's role. */
export function roleLoadPercent(pack: ContentPack, holder: HasRole): number {
    return roleEffectPercent(pack, holder, "load");
}

export function roleTravelSpeed(
    pack: ContentPack,
    holder: HasRole,
    type: "transferSpeed" | "scoutSpeed",
    baseSpeed: number
): number {
    const speedPercent = PERCENT + roleEffectPercent(pack, holder, type);
    return percentOf(baseSpeed, Math.max(MIN_TRAVEL_SPEED_PERCENT, speedPercent));
}
