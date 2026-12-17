import type { Base } from "../base/base.js";
import { FACT_KINDS, type Fact, type FactAttributeType, type FactKind } from "../fact/fact.js";
import type { Amounts } from "../shared/amounts.js";

/** Whether a fact attribute leaves the engine with its analytics event. */
export type AttributeExport = "export" | "withhold";

type AttributeExports<Attributes> = [keyof Attributes] extends [never]
    ? // `{}` would take any attribute, so a kind without any takes none.
      Readonly<Record<string, never>>
    : { readonly [Name in keyof Attributes]: AttributeExport };

type FactExports = {
    readonly [Kind in FactKind]: AttributeExports<(typeof FACT_KINDS)[Kind]>;
};

/**
 * What every fact exports to analytics, attribute by attribute. A fact kind or an attribute added
 * to FACT_KINDS doesn't compile until it is listed here, and an attribute listed here that the
 * fact doesn't have doesn't compile either. Only the attributes marked "export" are written, so
 * whatever a fact gains later stays in the engine until someone says otherwise. Free text that a
 * player writes, such as names and tags, is withheld.
 */
export const FACT_EXPORTS: FactExports = {
    "resource.gathered": { resourceId: "export", amount: "export", nodeLevel: "export" },
    "resource.transferred": { resourceId: "export", amount: "export" },
    "building.upgraded": { buildingId: "export", slot: "export", level: "export" },
    "unit.trained": { unitId: "export", count: "export" },
    "research.completed": { researchId: "export", level: "export" },
    "item.used": { itemId: "export", count: "export" },
    "purchase.made": { offerId: "export", currency: "export", price: "export" },
    "vip.levelUp": { previousLevel: "export", level: "export", points: "export" },
    "vip.dailyClaimed": { level: "export" },
    "signIn.claimed": { streak: "export" },
    "receipt.granted": { provider: "export", productId: "export", amounts: "export" },
    "receipt.voided": { productId: "export" },
    "spawn.defeated": { level: "export" },
    "attack.won": {},
    "base.scouted": {},
    "base.renamed": { oldName: "withhold", newName: "withhold" },
    "alliance.tagChanged": { oldTag: "withhold", newTag: "withhold" },
    "quest.claimed": { questId: "export", step: "export", activity: "export" },
};

/** Kinds only analytics records: no event or quest can score them. */
const LIFECYCLE_KINDS = {
    /** An account was created. */
    "account.created": {},
    /** A base was founded in its home world. */
    "base.founded": {},
} as const satisfies Record<string, Record<string, FactAttributeType>>;

export type AnalyticsKind = FactKind | keyof typeof LIFECYCLE_KINDS;

function isFactKind(kind: string): kind is FactKind {
    return Object.hasOwn(FACT_EXPORTS, kind);
}

/** The fact kind's export of each attribute, by name. */
function exportsOf(kind: FactKind): Readonly<Record<string, AttributeExport>> {
    return FACT_EXPORTS[kind];
}

function exportedOf(kind: FactKind): Record<string, FactAttributeType> {
    const types: Record<string, FactAttributeType> = FACT_KINDS[kind];
    const exports = exportsOf(kind);

    return Object.fromEntries(Object.entries(types).filter(([name]) => exports[name] === "export"));
}

/**
 * Every kind the engine writes to analytics, with the attributes its events carry: each fact kind
 * with its exported attributes, and the lifecycle kinds. Packs can't add kinds.
 */
export const ANALYTICS_KINDS: Readonly<
    Record<string, Readonly<Record<string, FactAttributeType>>>
> = {
    ...Object.fromEntries(
        Object.keys(FACT_KINDS).flatMap((kind) =>
            isFactKind(kind) ? [[kind, exportedOf(kind)]] : []
        )
    ),
    ...LIFECYCLE_KINDS,
};

export function isAnalyticsKind(kind: string): kind is AnalyticsKind {
    return Object.hasOwn(ANALYTICS_KINDS, kind);
}

export type AnalyticsAttributes = Record<string, string | number | Amounts>;

/**
 * An analytics event as rules and services make it. The repository that appends it gives it its
 * id, the pack version and the time it is recorded, since core reads no clock and makes no ids.
 */
export type NewAnalyticsEvent = {
    kind: AnalyticsKind;
    /** In game time: when a fact landed, or when an account or base was made. */
    occurredAt: Date;
    accountId: string;
    baseId: string | null;
    /** The base's home world. */
    worldId: string | null;
    /** The base's alliance at `occurredAt`, not now. */
    allianceId: string | null;
    attributes: AnalyticsAttributes;
};

/** One row of the analytics stream, as an exporter reads it. */
export type AnalyticsEvent = NewAnalyticsEvent & {
    /** A UUID v7, so ids sort roughly by when they were made. */
    id: string;
    /** Rises with every row; see docs/content-pack/analytics.md for what it promises. */
    seq: bigint;
    /** When the transaction that wrote the row started, by the database's clock. */
    recordedAt: Date;
    /** The `version` of the pack in `pack.json` that the writing server ran. */
    packVersion: string;
    /** Null until play sessions are recorded. */
    playSessionId: string | null;
};

/**
 * The analytics event of a fact the base recorded, with only the attributes FACT_EXPORTS lets out,
 * or null for a kind that isn't a fact kind.
 */
export function factEvent(
    base: Pick<Base, "id" | "accountId">,
    fact: Fact
): NewAnalyticsEvent | null {
    const { kind } = fact;
    if (!isFactKind(kind)) {
        return null;
    }

    const exports = exportsOf(kind);
    const attributes = Object.fromEntries(
        Object.entries(fact.attributes).filter(
            ([name]) => Object.hasOwn(exports, name) && exports[name] === "export"
        )
    );

    return {
        kind,
        occurredAt: fact.occurredAt,
        accountId: base.accountId,
        baseId: base.id,
        worldId: fact.worldId,
        allianceId: fact.allianceId,
        attributes,
    };
}
