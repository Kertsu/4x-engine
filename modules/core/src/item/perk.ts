import type { Colony, Perk } from "../colony/colony.js";
import type { ContentPack, GrantSource, ItemEffect } from "../content/content-pack.js";

export type PerkEffect = Extract<ItemEffect, { type: "perk" }>;

/** The colony's perks in use at `now`. */
export function activePerks(colony: Pick<Colony, "perks">, now: Date): Array<Perk> {
    return colony.perks.filter((perk) => perk.startedAt <= now && now < perk.endsAt);
}

/** The perk effect of an item, or undefined for an item that is not a perk. */
export function perkEffectOf(pack: ContentPack, itemId: string): PerkEffect | undefined {
    const effect = pack.items.find((item) => item.id === itemId)?.effect;
    return effect?.type === "perk" ? effect : undefined;
}

/** The perk effects active at `now`. */
export function perkEffects(
    pack: ContentPack,
    colony: Pick<Colony, "perks">,
    now: Date
): Array<PerkEffect> {
    return activePerks(colony, now).flatMap((perk) => {
        const effect = perkEffectOf(pack, perk.itemId);
        return effect ? [effect] : [];
    });
}

/** Grants of the perks active at `now`, for grantsFor's `extra`. */
export function perkGrants(
    pack: ContentPack,
    colony: Pick<Colony, "perks">,
    now: Date
): Array<GrantSource> {
    return perkEffects(pack, colony, now).map((effect) => effect.grants);
}

/** Whether the perk grants a shield. */
export function isShieldPerk(pack: ContentPack, perk: Perk): boolean {
    return (perkEffectOf(pack, perk.itemId)?.grants.shield ?? 0) > 0;
}

export function endShieldPerks(pack: ContentPack, colony: Colony): Colony {
    return { ...colony, perks: colony.perks.filter((perk) => !isShieldPerk(pack, perk)) };
}
