import type { ContentPack, GrantSource } from "../content/content-pack.js";
import { grantSourcesOf, type NarrowedPack } from "./grant-sources.js";

/** What isShielded depends on in this pack. The same for every base, so ask it once. */
export function shieldSourcesOf(pack: ContentPack): NarrowedPack {
    // With a shield in base.json every base always has one, whatever else it has.
    const isAlways = isShield(pack.base.grants);
    const { pack: narrowed, parts } = grantSourcesOf(
        pack,
        (grants) => !isAlways && isShield(grants)
    );
    const protection = isAlways ? undefined : pack.base.beginnerProtection;
    const endingIds = protection?.untilBuilding ? [protection.untilBuilding.buildingId] : [];

    return {
        pack: narrowed,
        parts: {
            ...parts,
            beginnerProtection: protection !== undefined,
            buildingIds: [...new Set([...parts.buildingIds, ...endingIds])],
        },
    };
}

function isShield({ shield = 0 }: GrantSource): boolean {
    return shield > 0;
}
