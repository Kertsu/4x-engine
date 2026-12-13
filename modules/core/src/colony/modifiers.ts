import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { perkEffects } from "../item/perk.js";
import { researchModifiers } from "../research/research.js";
import { roleModifiers } from "../role/role.js";
import { vipStatus } from "../vip/vip.js";
import type { Colony } from "./colony.js";
import { currentBuildingLevels } from "./economy.js";

/** Combat modifiers from settled buildings, research, role, VIP and active perks. */
export function colonyModifiers(
    pack: ContentPack,
    colony: Colony,
    now: Date
): Array<CombatModifier> {
    return [
        ...currentBuildingLevels(pack, colony.buildings).flatMap((level) => level.modifiers),
        ...researchModifiers(pack, colony.research),
        ...roleModifiers(pack, colony),
        ...(vipStatus(pack, colony).current?.modifiers ?? []),
        ...perkEffects(pack, colony, now).flatMap((effect) => effect.modifiers),
    ];
}
