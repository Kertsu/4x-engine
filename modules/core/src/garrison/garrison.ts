import type { Colony, Formation } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";

/** The colony's formations, one per march slot (the `marches` grant at `now`), empty if unset. */
export function formationsAt(pack: ContentPack, colony: Colony, now: Date): Array<Formation> {
    return Array.from(
        { length: grantsAt(pack, colony, now).marches },
        (_, slot): Formation => colony.formations[slot] ?? { army: {}, defends: false }
    );
}

/**
 * The units that defend the colony at `now`: ticked slots in order, each taking up to its
 * line-up from the units at home not already taken by an earlier slot. Units on a march, or in no
 * ticked slot, don't defend.
 */
export function garrison(pack: ContentPack, colony: Colony, now: Date): Army {
    const atHome = { ...colony.units };
    const defenders: Army = {};

    for (const formation of formationsAt(pack, colony, now).filter(
        (candidate) => candidate.defends
    )) {
        for (const [unitId, count] of Object.entries(formation.army)) {
            const taken = Math.min(count, atHome[unitId] ?? 0);

            if (taken > 0) {
                defenders[unitId] = (defenders[unitId] ?? 0) + taken;
                atHome[unitId] -= taken;
            }
        }
    }

    return defenders;
}
