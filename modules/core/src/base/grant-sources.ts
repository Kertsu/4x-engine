import type { ContentPack, GrantSource } from "../content/content-pack.js";

/**
 * The parts of a base that a question about its grants depends on in one pack, so that a read of
 * many bases loads nothing else. VIP points aren't listed: such a read has them for the profile.
 */
export type GrantParts = {
    role: boolean;
    perks: boolean;
    /** The founding and the forfeit. */
    beginnerProtection: boolean;
    /** The buildings whose levels count, and the builds that raise them. */
    buildingIds: ReadonlyArray<string>;
    /** The same for research. */
    researchIds: ReadonlyArray<string>;
};

export type NarrowedPack = {
    /**
     * The pack without the buildings, research, roles and items that don't matter to the question.
     * The answer is the same with it as with the whole pack, but faster for many bases.
     */
    pack: ContentPack;
    parts: GrantParts;
};

/**
 * The buildings, research, roles and perks of the pack with a source that `matters`. The same for
 * every base, so ask it once. Beginner protection isn't among the parts: it only gives a shield
 * (see shieldSourcesOf).
 */
export function grantSourcesOf(
    pack: ContentPack,
    matters: (grants: GrantSource) => boolean
): NarrowedPack {
    const hasLevel = ({ levels }: { levels: ReadonlyArray<{ grants: GrantSource }> }) =>
        levels.some(({ grants }) => matters(grants));

    const buildings = pack.buildings.filter(hasLevel);
    const research = pack.research.filter(hasLevel);
    const roles = pack.roles.filter(({ grants }) => matters(grants));
    const items = pack.items.filter(
        ({ effect }) => effect.type === "perk" && matters(effect.grants)
    );

    return {
        pack: { ...pack, buildings, research, roles, items },
        parts: {
            role: roles.length > 0,
            perks: items.length > 0,
            beginnerProtection: false,
            buildingIds: buildings.map(({ id }) => id),
            researchIds: research.map(({ id }) => id),
        },
    };
}
