import { BaseErrors } from "../base/base-errors.js";
import type { Base } from "../base/base.js";
import type { CommanderDef, ContentPack } from "../content/content-pack.js";
import { ProfileErrors } from "../profile/profile-errors.js";
import { CommanderErrors } from "./commander-errors.js";

/**
 * A commander the base has unlocked. It keeps it for good, also when the pack retires it. Its level
 * isn't kept: it follows from the experience and the stars (see commanderLevel).
 */
export type OwnedCommander = {
    commanderId: string;
    unlockedAt: Date;
    /** Its experience in all. A pack that has changed may allow less; it is kept all the same. */
    xp: number;
    /** Its stars, the first included, which every commander has. Kept in the same way. */
    stars: number;
};

/** What every commander starts with. */
const NEW_COMMANDER = { xp: 0, stars: 1 } as const;

/**
 * The commanders the base owns, in the pack's order. One that a development pack has dropped is
 * left out; the base keeps it.
 */
export function ownedCommanders(
    pack: ContentPack,
    base: Pick<Base, "commanders">
): Array<{ commander: CommanderDef; owned: OwnedCommander }> {
    const ownedById = new Map(base.commanders.map((owned) => [owned.commanderId, owned]));

    return pack.commanders.flatMap((commander) => {
        const owned = ownedById.get(commander.id);
        return owned ? [{ commander, owned }] : [];
    });
}

/**
 * The commander's level, and the highest one its stars allow. Experience and stars beyond what the
 * pack has now count as the most it has, and in full again once a pack allows them.
 */
export function commanderLevel(
    { levels, stars }: Pick<CommanderDef, "levels" | "stars">,
    owned: Pick<OwnedCommander, "xp" | "stars">
): { level: number; maxLevel: number } {
    const star = stars?.[Math.min(owned.stars, stars.length) - 1];
    const maxLevel = star?.maxLevel ?? levels.length;
    const reached = levels.findLastIndex(({ xp }) => xp <= owned.xp) + 1;

    return { level: Math.min(reached, maxLevel), maxLevel };
}

/**
 * Adds experience to a commander, up to what the highest level its stars allow takes. What is over
 * is lost.
 *
 * Throws `MAX_LEVEL_REACHED` when it has that much already, so it would gain nothing.
 */
export function gainCommanderXp(
    commander: CommanderDef,
    owned: OwnedCommander,
    amount: number
): OwnedCommander {
    const { maxLevel } = commanderLevel(commander, owned);
    const maxXp = commander.levels[maxLevel - 1].xp;
    if (owned.xp >= maxXp) {
        throw BaseErrors.MAX_LEVEL_REACHED(`commander "${commander.id}" can't gain experience`);
    }

    return { ...owned, xp: Math.min(owned.xp + amount, maxXp) };
}

/** The base with `changed` in place of what it had of that commander. */
export function replaceCommander(base: Base, changed: OwnedCommander): Base {
    return {
        ...base,
        commanders: base.commanders.map((owned) =>
            owned.commanderId === changed.commanderId ? changed : owned
        ),
    };
}

/** Throws `UNKNOWN_COMMANDER` for a commander the pack doesn't have. */
export function getCommander(pack: ContentPack, commanderId: string): CommanderDef {
    const commander = pack.commanders.find(({ id }) => id === commanderId);
    if (!commander) {
        throw CommanderErrors.UNKNOWN_COMMANDER(`unknown commander "${commanderId}"`);
    }

    return commander;
}

export function ownsCommander(base: Pick<Base, "commanders">, commanderId: string): boolean {
    return base.commanders.some((owned) => owned.commanderId === commanderId);
}

/**
 * The one way a base gets a commander, whatever pays for it. Whether a retired one may still be
 * had is up to the caller.
 *
 * Throws `ALREADY_UNLOCKED` for one it owns.
 */
export function unlockCommander(base: Base, commander: CommanderDef, now: Date): Base {
    if (ownsCommander(base, commander.id)) {
        throw ProfileErrors.ALREADY_UNLOCKED(`commander "${commander.id}" is already unlocked`);
    }

    return {
        ...base,
        commanders: [
            ...base.commanders,
            { commanderId: commander.id, unlockedAt: now, ...NEW_COMMANDER },
        ],
    };
}
