import type { ContentPack, GrantSource, Grants } from "../content/content-pack.js";
import { perkGrants } from "../item/perk.js";
import { currentResearchLevels } from "../research/research.js";
import { roleOf } from "../role/role.js";
import { vipStatus } from "../vip/vip.js";
import type { Base } from "./base.js";
import { beginnerProtectionGrants } from "./beginner-protection.js";
import { currentBuildingLevels } from "./economy.js";
import { levelsAt, type RisingLevels } from "./finished-levels.js";

/** The parts of a base that its grants come from. */
export type GrantHolder = Pick<
    Base,
    | "buildings"
    | "research"
    | "role"
    | "vipPoints"
    | "perks"
    | "foundedAt"
    | "beginnerProtectionForfeitedAt"
>;

/** The same of a base that needn't be settled: its levels as last saved, with what raises them. */
export type GrantState = GrantHolder & RisingLevels;

/** Sums grant sources. A size cap stays null unless some source sets it. */
export function sumGrants(sources: Array<GrantSource>): Grants {
    const total: Grants = {
        marches: 0,
        marchSize: null,
        rallySize: null,
        garrisonCapacity: null,
        transfers: 0,
        transferLoad: null,
        transferIntake: null,
        scouts: 0,
        scoutDetail: 0,
        antiScout: 0,
        buildQueues: 0,
        trainingQueues: 0,
        researchQueues: 0,
        shield: 0,
        rename: 0,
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
        if (source.rename === 1) {
            total.rename = 1;
        }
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
        if (source.transferIntake !== undefined) {
            total.transferIntake = (total.transferIntake ?? 0) + source.transferIntake;
        }
    }

    return total;
}

/**
 * Permanent grants from base settings, building and research levels, role and VIP, summed.
 * Only the current level of each source counts. `extra` takes caller-supplied active grants.
 * What a base has at a moment, a shield above all, is grantsAt's to say.
 */
export function grantsFor(
    pack: ContentPack,
    base: Pick<Base, "buildings" | "research" | "role" | "vipPoints">,
    extra: Array<GrantSource> = []
): Grants {
    return sumGrants([
        pack.base.grants,
        roleOf(pack, base)?.grants ?? {},
        vipStatus(pack, base).current?.grants ?? {},
        ...currentBuildingLevels(pack, base.buildings).map((level) => level.grants),
        ...currentResearchLevels(pack, base.research).map((level) => level.grants),
        ...extra,
    ]);
}

/**
 * Grants of a base settled to `now` from every source: the permanent ones, the perks active then,
 * its beginner protection and any extra grants. Every check of a shield (see isShielded), and the
 * owner's view, go through here, so a new source that depends on time is added here once. A source
 * that can give a shield is added to shieldSourcesOf too, or the map doesn't show it.
 */
export function grantsAt(
    pack: ContentPack,
    base: GrantHolder,
    now: Date,
    extra: Array<GrantSource> = []
): Grants {
    return grantsFor(pack, base, [
        ...perkGrants(pack, base, now),
        ...beginnerProtectionGrants(pack, base, now),
        ...extra,
    ]);
}

/**
 * The same for a base that needn't be settled to `at`: a build or research that has finished by
 * then counts, as a settle would count it. So the grants of a base can be known without loading or
 * settling all of it.
 */
export function unsettledGrantsAt(
    pack: ContentPack,
    base: GrantState,
    at: Date,
    extra: Array<GrantSource> = []
): Grants {
    return grantsAt(pack, { ...base, ...levelsAt(base, at) }, at, extra);
}
