import type { Base, Formation } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";

/** The base's formations, one per march slot (the `marches` grant at `now`), empty if unset. */
export function formationsAt(pack: ContentPack, base: Base, now: Date): Array<Formation> {
    return Array.from(
        { length: grantsAt(pack, base, now).marches },
        (_, slot): Formation => base.formations[slot] ?? { army: {}, defends: false }
    );
}

/**
 * The units that defend the base at `now`: ticked slots in order, each taking up to its
 * line-up from the units at home not already taken by an earlier slot. Units on a march, or in no
 * ticked slot, don't defend.
 */
export function garrison(pack: ContentPack, base: Base, now: Date): Army {
    const atHome = { ...base.units };
    const defenders: Army = {};

    for (const formation of formationsAt(pack, base, now).filter(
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
