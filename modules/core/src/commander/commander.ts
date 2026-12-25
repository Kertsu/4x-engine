import type { Base } from "../base/base.js";
import type { CommanderDef, ContentPack } from "../content/content-pack.js";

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
