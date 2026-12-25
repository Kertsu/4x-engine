import type { Base } from "../base/base.js";
import { deductItems } from "../base/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { requireNotRetired } from "../content/retired.js";
import { settle } from "../settle/settle.js";
import { CommanderErrors } from "./commander-errors.js";
import { getCommander, unlockCommander } from "./commander.js";

/**
 * Pays the commander's `synthesize.itemCost` and unlocks it.
 *
 * Throws `UNKNOWN_COMMANDER` for an id the pack doesn't have, `RETIRED` for one it has retired,
 * `ALREADY_UNLOCKED` for one the base owns, `NOT_SYNTHESIZABLE` for one without `synthesize`, and
 * `INSUFFICIENT_ITEMS` when the base can't pay.
 */
export function synthesizeCommander(
    pack: ContentPack,
    base: Base,
    commanderId: string,
    now: Date
): Base {
    const settled = settle(pack, base, now);

    const commander = getCommander(pack, commanderId);
    requireNotRetired("commander", commander);
    const unlocked = unlockCommander(settled, commander, now);
    if (!commander.synthesize) {
        throw CommanderErrors.NOT_SYNTHESIZABLE(`commander "${commanderId}" can't be synthesized`);
    }

    return { ...unlocked, items: deductItems(settled.items, commander.synthesize.itemCost) };
}
