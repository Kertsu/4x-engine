/** The type of one fact attribute; rules are checked against it at boot. */
export type FactAttributeType = "string" | "number";

/**
 * Every fact kind the engine records, with its typed attributes. Fact rules may only name these
 * kinds and filter or count by these attributes.
 */
export const FACT_KINDS = {
    /** A march came home with `amount` of `resourceId` gathered at a node of `nodeLevel`. */
    "resource.gathered": { resourceId: "string", amount: "number", nodeLevel: "number" },
    /** A build finished, bringing `buildingId` to `level`. */
    "building.upgraded": { buildingId: "string", level: "number" },
    /** A training job finished: `count` units of `unitId` joined the colony. */
    "unit.trained": { unitId: "string", count: "number" },
    /** Research finished, bringing `researchId` to `level`. */
    "research.completed": { researchId: "string", level: "number" },
    /** A store offer was bought for `price` of `currency` (a resource or item id). */
    "purchase.made": { offerId: "string", currency: "string", price: "number" },
    /** A march won its fight at a spawn holding an encounter at `level`. */
    "spawn.defeated": { level: "number" },
    /** A march beat another colony's garrison. */
    "attack.won": {},
    /** A player claimed a quest's zero-based `step`, worth `activity` activity points. */
    "quest.claimed": { questId: "string", step: "number", activity: "number" },
} as const satisfies Record<string, Record<string, FactAttributeType>>;

export type FactKind = keyof typeof FACT_KINDS;

/**
 * Something that happened to a colony, recorded during settle at the moment it lands
 * (`occurredAt`), with the colony's alliance and group then. Events and quests score facts; they are not
 * stored.
 */
export type Fact = {
    kind: string;
    occurredAt: Date;
    allianceId: string | null;
    groupId: string | null;
    attributes: Record<string, string | number>;
};
import type { FactRule } from "../content/content-pack.js";

/** Unweighted points for a matching fact, or zero if the fact does not match. */
export function pointsForFact(rule: FactRule, fact: Fact): number {
    if (rule.on !== fact.kind || !matches(rule, fact)) {
        return 0;
    }
    if (typeof rule.points === "number") {
        return rule.points;
    }

    const counted = Number(fact.attributes[rule.points.per]);
    return Math.floor(counted / rule.points.each) * rule.points.points;
}

function matches(rule: FactRule, fact: Fact): boolean {
    return Object.entries(rule.where).every(([key, filter]) => {
        const value = fact.attributes[key];

        if (Array.isArray(filter)) {
            return filter.includes(value);
        }
        if (typeof filter === "object") {
            return (
                typeof value === "number" &&
                (filter.min === undefined || value >= filter.min) &&
                (filter.max === undefined || value <= filter.max)
            );
        }

        return value === filter;
    });
}
