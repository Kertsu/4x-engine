import type { ContentPack, GrantSource, Grants } from "../content/content-pack.js";
import { perkGrants } from "../item/perk.js";
import { currentResearchLevels } from "../research/research.js";
import { roleOf, type HasRole } from "../role/role.js";
import type { Colony } from "./colony.js";
import { currentBuildingLevels } from "./economy.js";

/** Sums grant sources. A size cap stays null unless some source sets it. */
export function sumGrants(sources: GrantSource[]): Grants {
    const total: Grants = {
        marches: 0,
        marchSize: null,
        rallySize: null,
        garrisonCapacity: null,
        transfers: 0,
        transferLoad: null,
        scouts: 0,
        scoutDetail: 0,
        antiScout: 0,
        buildQueues: 0,
        trainingQueues: 0,
        researchQueues: 0,
        shield: 0,
    };

    for (const source of sources) {
        total.marches += source.marches ?? 0;
        total.transfers += source.transfers ?? 0;
        total.scouts += source.scouts ?? 0;
        total.scoutDetail += source.scoutDetail ?? 0;
        total.antiScout += source.antiScout ?? 0;
        total.buildQueues += source.buildQueues ?? 0;
        total.trainingQueues += source.trainingQueues ?? 0;
        total.researchQueues += source.researchQueues ?? 0;
        total.shield += source.shield ?? 0;
        if (source.marchSize !== undefined) {
            total.marchSize = (total.marchSize ?? 0) + source.marchSize;
        }
        if (source.rallySize !== undefined) {
            total.rallySize = (total.rallySize ?? 0) + source.rallySize;
        }
        if (source.garrisonCapacity !== undefined) {
            total.garrisonCapacity = (total.garrisonCapacity ?? 0) + source.garrisonCapacity;
        }
        if (source.transferLoad !== undefined) {
            total.transferLoad = (total.transferLoad ?? 0) + source.transferLoad;
        }
    }

    return total;
}

/**
 * What the colony's settings, current building levels and finished research grant, summed. Like
 * `storage`, a building or research counts only its current level's grants. `extra` takes any
 * other source (a perk, an item) that the caller has found active; the engine just adds it.
 */
export function grantsFor(
    pack: ContentPack,
    colony: Pick<Colony, "buildings" | "research"> & HasRole,
    extra: GrantSource[] = []
): Grants {
    return sumGrants([
        pack.colony.grants,
        roleOf(pack, colony)?.grants ?? {},
        ...currentBuildingLevels(pack, colony.buildings).map((level) => level.grants),
        ...currentResearchLevels(pack, colony.research).map((level) => level.grants),
        ...extra,
    ]);
}

/** Grants from every source, including the perks and any extra grants active at `now`. */
export function grantsAt(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    extra: GrantSource[] = []
): Grants {
    return grantsFor(pack, colony, [...perkGrants(pack, colony, now), ...extra]);
}
