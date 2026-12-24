import type { ContentPack } from "../content/content-pack.js";
import { isShieldPerk } from "../item/perk.js";
import type { Base } from "./base.js";

/**
 * Ends the shields a base gives up by acting against another one: its shield perks, and its
 * beginner protection, for good. Every such action calls this one function: an attack, a scout,
 * and starting or joining a rally on a base. The first of them is the forfeit, and its time is
 * kept whether or not the pack protects beginners now, so no later pack brings protection back.
 * Shields from other sources (a building, research, role or VIP) stay.
 */
export function endShields(pack: ContentPack, base: Base, now: Date): Base {
    return {
        ...base,
        perks: base.perks.filter((perk) => !isShieldPerk(pack, perk)),
        beginnerProtectionForfeitedAt: base.beginnerProtectionForfeitedAt ?? now,
    };
}
