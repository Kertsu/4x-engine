import type { ContentPack, GrantSource } from "../content/content-pack.js";
import { addSeconds } from "../shared/time.js";
import type { Base } from "./base.js";
import { unmetRequirements } from "./requirements.js";

/** A base's beginner protection by the pack's rules, at one moment. */
export type BeginnerProtection = {
    active: boolean;
    /** When it ends at the latest; a finished building or a forfeit can end it sooner. */
    endsAt: Date;
    /** The building level that ends it once finished, or null when the pack names none. */
    untilBuilding: { buildingId: string; level: number } | null;
    /** The base's first action against another one, also when the protection had ended by then. */
    forfeitedAt: Date | null;
};

type ProtectedBase = Pick<
    Base,
    "foundedAt" | "beginnerProtectionForfeitedAt" | "buildings" | "research"
>;

/**
 * The protection of a base settled to `at`, or null when the pack has none or the founding wasn't
 * recorded. It ends at the first of: `seconds` after the founding, any instance of `untilBuilding`
 * finishing its level (counted as `requires` counts it), and the forfeit (see endShields), which
 * counts from its own moment on. Nothing stores the end, so it follows the pack that runs now.
 */
export function beginnerProtectionAt(
    pack: ContentPack,
    base: ProtectedBase,
    at: Date
): BeginnerProtection | null {
    const settings = pack.base.beginnerProtection;
    if (!settings || !base.foundedAt) {
        return null;
    }

    const { seconds, untilBuilding = null } = settings;
    const endsAt = addSeconds(base.foundedAt, seconds);
    const forfeitedAt = base.beginnerProtectionForfeitedAt;
    const isGrown = untilBuilding !== null && unmetRequirements(base, [untilBuilding]).length === 0;
    const isForfeited = forfeitedAt !== null && forfeitedAt <= at;

    return { active: at < endsAt && !isGrown && !isForfeited, endsAt, untilBuilding, forfeitedAt };
}

/** The shield of beginner protection while it is active, as a source for grantsAt. */
export function beginnerProtectionGrants(
    pack: ContentPack,
    base: ProtectedBase,
    at: Date
): Array<GrantSource> {
    return beginnerProtectionAt(pack, base, at)?.active ? [{ shield: 1 }] : [];
}
