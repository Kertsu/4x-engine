import type { Base } from "../base/base.js";
import { deductItems, deductResources } from "../base/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { requireNotRetired } from "../content/retired.js";
import { settle } from "../settle/settle.js";
import { CommanderErrors } from "./commander-errors.js";
import { getCommander, replaceCommander, unlockCommander } from "./commander.js";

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

/**
 * Pays the next star of a commander the base owns, also of one the pack has retired. `star` is the
 * star the player asks for, so a request sent twice never pays for the one after it.
 *
 * Throws `UNKNOWN_COMMANDER` for an id the pack doesn't have, `COMMANDER_NOT_OWNED`,
 * `NOT_NEXT_STAR` unless `star` is one more than the commander has, `MAX_STARS_REACHED` when the
 * pack has no such star, and `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when the base can't
 * pay.
 */
export function addCommanderStar(
    pack: ContentPack,
    base: Base,
    { commanderId, star }: { commanderId: string; star: number },
    now: Date
): Base {
    const settled = settle(pack, base, now);

    const { stars = [] } = getCommander(pack, commanderId);
    const owned = settled.commanders.find((candidate) => candidate.commanderId === commanderId);
    if (!owned) {
        throw CommanderErrors.COMMANDER_NOT_OWNED(`the base has no commander "${commanderId}"`);
    }
    if (star !== owned.stars + 1) {
        throw CommanderErrors.NOT_NEXT_STAR(`"${commanderId}" has ${owned.stars} stars`);
    }
    const next = stars[star - 1];
    if (!next) {
        throw CommanderErrors.MAX_STARS_REACHED();
    }

    return {
        ...replaceCommander(settled, { ...owned, stars: star }),
        resources: deductResources(settled.resources, next.cost),
        items: deductItems(settled.items, next.itemCost ?? {}),
    };
}
