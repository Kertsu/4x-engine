import type { ContentPack } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
import type { Base } from "./base.js";

/** The kinds of retired entries a base can hold. */
export type RetiredKind =
    | "resources"
    | "buildings"
    | "units"
    | "research"
    | "items"
    | "roles"
    | "commanders";

/** By kind, the ids of what a base holds that its pack has retired; kinds without any left out. */
export type RetiredHoldings = Partial<Record<RetiredKind, Array<string>>>;

/**
 * What the base holds of retired entries: resources it has or owes, buildings with a built or
 * queued instance, units at home, wounded, training, healing or out on a march, research with a
 * level or queued, items in stock or with a perk running, its role, and its commanders. All of it
 * keeps working.
 */
export function retiredHoldings(pack: ContentPack, base: Base): RetiredHoldings {
    const held: Record<RetiredKind, Set<string>> = {
        resources: new Set(
            [...Object.entries(base.resources), ...Object.entries(base.debt)].flatMap(
                ([id, amount]) => (amount > 0 ? [id] : [])
            )
        ),
        buildings: new Set([
            ...Object.entries(base.buildings).flatMap(([id, levels]) =>
                levels.some((level) => level > 0) ? [id] : []
            ),
            ...base.buildQueue.map((job) => job.buildingId),
        ]),
        units: new Set(
            [
                base.units,
                base.wounded,
                ...base.marches.filter((march) => !march.returned).map((march) => march.army),
            ]
                .flatMap((army) => Object.entries(army))
                .flatMap(([id, count]) => (count > 0 ? [id] : []))
                .concat([...base.trainingQueue, ...base.healQueue].map((job) => job.unitId))
        ),
        research: new Set([
            ...Object.entries(base.research).flatMap(([id, level]) => (level > 0 ? [id] : [])),
            ...base.researchQueue.map((job) => job.researchId),
        ]),
        items: new Set([
            ...Object.entries(base.items).flatMap(([id, count]) => (count > 0 ? [id] : [])),
            ...base.perks.map((perk) => perk.itemId),
        ]),
        roles: new Set(base.role === null ? [] : [base.role]),
        commanders: new Set(base.commanders.map(({ commanderId }) => commanderId)),
    };
    const entries: Array<[RetiredKind, ReadonlyArray<{ id: string; retired?: boolean }>]> = [
        ["resources", pack.resources],
        ["buildings", pack.buildings],
        ["units", pack.units],
        ["research", pack.research],
        ["items", pack.items],
        ["roles", pack.roles],
        ["commanders", pack.commanders],
    ];

    const holdings: RetiredHoldings = {};
    for (const [kind, ofKind] of entries) {
        const ids = ofKind.filter((entry) => isRetired(entry) && held[kind].has(entry.id));
        if (ids.length > 0) {
            holdings[kind] = ids.map(({ id }) => id);
        }
    }
    return holdings;
}
