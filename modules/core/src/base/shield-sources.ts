import type { ContentPack, GrantSource } from "../content/content-pack.js";

/**
 * The parts of a base that can give or end a shield in one pack, so that a read of many bases
 * loads nothing else. VIP points aren't listed: such a read has them for the profile.
 */
export type ShieldParts = {
    role: boolean;
    perks: boolean;
    /** The founding and the forfeit. */
    beginnerProtection: boolean;
    /** The buildings whose levels count, and the builds that raise them. */
    buildingIds: ReadonlyArray<string>;
    /** The same for research. */
    researchIds: ReadonlyArray<string>;
};

export type ShieldSources = {
    /**
     * The pack without the buildings, research and items that never give a shield. isShielded
     * answers the same with it as with the whole pack, but faster for many bases.
     */
    pack: ContentPack;
    parts: ShieldParts;
};

/** What isShielded depends on in this pack. The same for every base, so ask it once. */
export function shieldSourcesOf(pack: ContentPack): ShieldSources {
    // With a shield in base.json every base always has one, whatever else it has.
    const isAlways = isShield(pack.base.grants);
    const only = <Entry>(entries: Array<Entry>, givesShield: (entry: Entry) => boolean) =>
        isAlways ? [] : entries.filter(givesShield);

    const buildings = only(pack.buildings, ({ levels }) => hasShieldLevel(levels));
    const research = only(pack.research, ({ levels }) => hasShieldLevel(levels));
    const roles = only(pack.roles, ({ grants }) => isShield(grants));
    const items = only(
        pack.items,
        ({ effect }) => effect.type === "perk" && isShield(effect.grants)
    );
    const protection = isAlways ? undefined : pack.base.beginnerProtection;
    const endingIds = protection?.untilBuilding ? [protection.untilBuilding.buildingId] : [];

    return {
        pack: { ...pack, buildings, research, roles, items },
        parts: {
            role: roles.length > 0,
            perks: items.length > 0,
            beginnerProtection: protection !== undefined,
            buildingIds: [...new Set([...buildings.map(({ id }) => id), ...endingIds])],
            researchIds: research.map(({ id }) => id),
        },
    };
}

function hasShieldLevel(levels: ReadonlyArray<{ grants: GrantSource }>): boolean {
    return levels.some(({ grants }) => isShield(grants));
}

function isShield({ shield = 0 }: GrantSource): boolean {
    return shield > 0;
}
