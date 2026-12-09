import type { Colony, Formation } from "../colony/colony.js";
import { requireValidArmy } from "../combat/army.js";
import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { GarrisonErrors } from "./garrison-errors.js";
import { formationsAt } from "./garrison.js";

/**
 * Saves the line-up of march slot `slot` (0-based, below the `marches` grant). The army may be
 * empty, and may name more units than the colony has: only units at home when an attack lands
 * defend.
 *
 * Throws `UNKNOWN_FORMATION` for a slot past the `marches` grant, and what requireValidArmy
 * throws for the army.
 */
export function setFormation(
    pack: ContentPack,
    colony: Colony,
    slot: number,
    formation: Formation,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const formations = formationsAt(pack, settled, now);

    if (!Number.isInteger(slot) || slot < 0 || slot >= formations.length) {
        throw GarrisonErrors.UNKNOWN_FORMATION(`slots are 0-${formations.length - 1}`);
    }

    requireValidArmy(pack, formation.army);

    formations[slot] = { army: { ...formation.army }, defends: formation.defends };

    return { ...settled, formations };
}
