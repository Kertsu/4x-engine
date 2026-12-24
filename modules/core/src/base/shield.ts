import type { ContentPack, GrantSource } from "../content/content-pack.js";
import { isShieldPerk } from "../item/perk.js";
import type { Base } from "./base.js";
import { levelsAt, type RisingLevels } from "./finished-levels.js";
import { grantsAt, type GrantHolder } from "./grants.js";

/** The parts of a base that decide whether it is shielded. */
export type ShieldState = GrantHolder & RisingLevels;

/**
 * Whether the base is shielded at `at`: the one rule for sending an attack or a scout, for their
 * landings, and for what other players see. The base needn't be settled to `at`: whatever ends or
 * gives a shield by then counts, a perk's end and a finished build or research too.
 */
export function isShielded(
    pack: ContentPack,
    base: ShieldState,
    at: Date,
    extra: Array<GrantSource> = []
): boolean {
    return grantsAt(pack, { ...base, ...levelsAt(base, at) }, at, extra).shield > 0;
}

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
