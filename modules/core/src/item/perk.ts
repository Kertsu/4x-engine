import type { Base, Perk } from "../base/base.js";
import type { ContentPack, GrantSource, ItemEffect } from "../content/content-pack.js";

export type PerkEffect = Extract<ItemEffect, { type: "perk" }>;

/** The base's perks in use at `now`. */
export function activePerks(base: Pick<Base, "perks">, now: Date): Array<Perk> {
    return base.perks.filter((perk) => perk.startedAt <= now && now < perk.endsAt);
}

/** The perk effect of an item, or undefined for an item that is not a perk. */
export function perkEffectOf(pack: ContentPack, itemId: string): PerkEffect | undefined {
    const effect = pack.items.find((item) => item.id === itemId)?.effect;
    return effect?.type === "perk" ? effect : undefined;
}

/** The perk effects active at `now`. */
export function perkEffects(
    pack: ContentPack,
    base: Pick<Base, "perks">,
    now: Date
): Array<PerkEffect> {
    return activePerks(base, now).flatMap((perk) => {
        const effect = perkEffectOf(pack, perk.itemId);
        return effect ? [effect] : [];
    });
}

/** Grants of the perks active at `now`, for grantsFor's `extra`. */
export function perkGrants(
    pack: ContentPack,
    base: Pick<Base, "perks">,
    now: Date
): Array<GrantSource> {
    return perkEffects(pack, base, now).map((effect) => effect.grants);
}

/** Whether the perk grants a shield. */
export function isShieldPerk(pack: ContentPack, perk: Perk): boolean {
    return (perkEffectOf(pack, perk.itemId)?.grants.shield ?? 0) > 0;
}

export function endShieldPerks(pack: ContentPack, base: Base): Base {
    return { ...base, perks: base.perks.filter((perk) => !isShieldPerk(pack, perk)) };
}
