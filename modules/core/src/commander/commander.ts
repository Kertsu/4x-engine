import type { Base } from "../base/base.js";
import type { CommanderDef, ContentPack } from "../content/content-pack.js";
import { ProfileErrors } from "../profile/profile-errors.js";
import { CommanderErrors } from "./commander-errors.js";

/** A commander the base has unlocked. It keeps it for good, also when the pack retires it. */
export type OwnedCommander = { commanderId: string; unlockedAt: Date };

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
        commanders: [...base.commanders, { commanderId: commander.id, unlockedAt: now }],
    };
}
