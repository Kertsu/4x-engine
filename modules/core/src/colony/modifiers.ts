import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { perkEffects } from "../item/perk.js";
import { researchModifiers } from "../research/research.js";
import { roleModifiers } from "../role/role.js";
import type { Colony } from "./colony.js";

/** The modifiers the colony's units fight with at `now`: research, role and active perks. */
export function colonyModifiers(pack: ContentPack, colony: Colony, now: Date): CombatModifier[] {
    return [
        ...researchModifiers(pack, colony.research),
        ...roleModifiers(pack, colony),
        ...perkEffects(pack, colony, now).flatMap((effect) => effect.modifiers),
    ];
}
