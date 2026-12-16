import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { perkEffects } from "../item/perk.js";
import { researchModifiers } from "../research/research.js";
import { roleModifiers } from "../role/role.js";
import { vipStatus } from "../vip/vip.js";
import type { Base } from "./base.js";
import { currentBuildingLevels } from "./economy.js";

/** Combat modifiers from settled buildings, research, role, VIP and active perks. */
export function baseModifiers(pack: ContentPack, base: Base, now: Date): Array<CombatModifier> {
    return [
        ...currentBuildingLevels(pack, base.buildings).flatMap((level) => level.modifiers),
        ...researchModifiers(pack, base.research),
        ...roleModifiers(pack, base),
        ...(vipStatus(pack, base).current?.modifiers ?? []),
        ...perkEffects(pack, base, now).flatMap((effect) => effect.modifiers),
    ];
}
