import type { FactRule } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";

/** The type of one fact attribute; rules are checked against it at boot. */
export type FactAttributeType = "string" | "number" | "amounts";

/**
 * Every fact kind the engine records, with its typed attributes. Fact rules may only name these
 * kinds and filter or count by these attributes.
 */
export const FACT_KINDS = {
    /** A march came home with `amount` of `resourceId` gathered at a node of `nodeLevel`. */
    "resource.gathered": { resourceId: "string", amount: "number", nodeLevel: "number" },
    /** A shipment landed with `amount` of `resourceId` after tax, before storage caps. */
    "resource.transferred": { resourceId: "string", amount: "number" },
    /** A build finished, bringing the instance in `slot` of `buildingId` to `level`. */
    "building.upgraded": { buildingId: "string", slot: "number", level: "number" },
    /** A training job finished: `count` units of `unitId` joined the base. */
    "unit.trained": { unitId: "string", count: "number" },
    /** Research finished, bringing `researchId` to `level`. */
    "research.completed": { researchId: "string", level: "number" },
    /** A player used `count` of `itemId` at once, whatever its effect. */
    "item.used": { itemId: "string", count: "number" },
    /** A store offer was bought for `price` of `currency` (a resource or item id). */
    "purchase.made": { offerId: "string", currency: "string", price: "number" },
    "vip.levelUp": { previousLevel: "number", level: "number", points: "number" },
    "vip.dailyClaimed": { level: "number" },
    "signIn.claimed": { streak: "number" },
    "receipt.granted": { provider: "string", productId: "string", amounts: "amounts" },
    "receipt.voided": { productId: "string" },
    /** A march won its fight at a spawn holding an encounter at `level`. */
    "spawn.defeated": { level: "number" },
    /** A march beat another base's garrison. */
    "attack.won": {},
    "base.scouted": {},
    "base.renamed": { oldName: "string", newName: "string" },
    /** A member changed its alliance's tag; `oldTag` is "" when the alliance had none. */
    "alliance.tagChanged": { oldTag: "string", newTag: "string" },
    /** A player claimed a quest's zero-based `step`, worth `activity` activity points. */
    "quest.claimed": { questId: "string", step: "number", activity: "number" },
} as const satisfies Record<string, Record<string, FactAttributeType>>;

export type FactKind = keyof typeof FACT_KINDS;

/**
 * Something that happened to a base, recorded during settle at the moment it lands
 * (`occurredAt`), with the base's alliance then and its home world. Events and quests score facts;
 * they are not stored.
 */
export type Fact = {
    kind: string;
    occurredAt: Date;
    allianceId: string | null;
    worldId: string;
    attributes: Record<string, string | number | Amounts>;
};

export function attributesOf(kind: string): Record<string, FactAttributeType> | undefined {
    const kinds: Record<string, Record<string, FactAttributeType>> = FACT_KINDS;
    return Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
}

export function ruleAttribute(
    attributes: Record<string, FactAttributeType> | undefined,
    path: string
): { name: string; type: "string" | "number"; resourceId?: string } | undefined {
    const [name, resourceId, extra] = path.split(".");
    const type = attributes && Object.hasOwn(attributes, name) ? attributes[name] : undefined;
    if (type === "amounts") {
        return resourceId && extra === undefined ? { name, type: "number", resourceId } : undefined;
    }
    return type && resourceId === undefined ? { name, type } : undefined;
}

type ScorableFact = Pick<Fact, "kind" | "attributes">;

function ruleValue(fact: ScorableFact, path: string): string | number | undefined {
    const attribute = ruleAttribute(attributesOf(fact.kind), path);
    if (!attribute) {
        return undefined;
    }

    const value = fact.attributes[attribute.name];
    if (attribute.resourceId !== undefined) {
        return typeof value === "object" && Object.hasOwn(value, attribute.resourceId)
            ? value[attribute.resourceId]
            : 0;
    }
    return typeof value === "object" ? undefined : value;
}

/** Unweighted points for a matching fact, or zero if the fact does not match. */
export function pointsForFact(rule: FactRule, fact: ScorableFact): number {
    if (rule.on !== fact.kind || !matches(rule, fact)) {
        return 0;
    }
    if (typeof rule.points === "number") {
        return rule.points;
    }

    const counted = ruleValue(fact, rule.points.per);
    return typeof counted === "number"
        ? Math.floor(counted / rule.points.each) * rule.points.points
        : 0;
}

function matches(rule: FactRule, fact: ScorableFact): boolean {
    return Object.entries(rule.where).every(([key, filter]) => {
        const value = ruleValue(fact, key);

        if (Array.isArray(filter)) {
            return value !== undefined && filter.includes(value);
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
