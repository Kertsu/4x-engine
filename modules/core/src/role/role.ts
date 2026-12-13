import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack, RoleDef } from "../content/content-pack.js";

/** Anything that may have picked a role: a colony, or part of one. */
export type HasRole = { role?: string | null };

export function roleOf(pack: ContentPack, holder: HasRole): RoleDef | undefined {
    return pack.roles.find((role) => role.id === holder.role);
}

/** The modifiers of the colony's role, for both attacking and defending (filtered by `when`). */
export function roleModifiers(pack: ContentPack, holder: HasRole): Array<CombatModifier> {
    return roleOf(pack, holder)?.modifiers ?? [];
}
