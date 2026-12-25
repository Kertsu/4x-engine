import { z } from "zod";

import { requireOddsShownForSale } from "../drop/odds-for-sale.js";
import { NotificationPackSchema } from "../notification/notification.js";
import { defineErrors } from "../shared/domain-error.js";
import type {
    ALLIANCE_PERMISSIONS,
    AllianceRankSchema,
    AllianceRewardSchema,
    AllianceTitleSchema,
    BaseEffectSchema,
    BuildingLevelSchema,
    DropEntrySchema,
    EncounterLevelSchema,
    FactRuleSchema,
    GrantsSchema,
    ItemEffectSchema,
    NodeDefSchema,
    ResearchLevelSchema,
    RewardSchema,
    SpawnDefSchema,
} from "./content-schemas.js";
import {
    BuildingDefSchema,
    BaseSettingsSchema,
    ChatPackSchema,
    CommanderDefSchema,
    DEFAULT_MAP,
    DropTableSchema,
    EncounterDefSchema,
    EventTemplateSchema,
    id,
    MatchFormatSchema,
    ItemDefSchema,
    MapDefSchema,
    ProductSchema,
    ProfileSchema,
    type LevelRequirementSchema,
    type PurchaseRequirementsSchema,
    type RequirementSchema,
    QuestPackSchema,
    ResearchDefSchema,
    ResourceDefSchema,
    RoleDefSchema,
    SignInPackSchema,
    StoreOfferSchema,
    TimeSettingsSchema,
    UnitDefSchema,
    VipPackSchema,
} from "./content-schemas.js";
import { validateContentPack } from "./content-validation.js";
import { findRetiredReferences } from "./retired-references.js";

export const ContentErrors = defineErrors({
    INVALID_CONTENT_PACK: "internal",
    PACK_DUPLICATE_KIND_SOURCE: "internal",
    /** Live content grants, costs, produces, trains in or requires a retired entry. */
    PACK_RETIRED_REFERENCE: "internal",
});

export const ContentPackSchema = z
    .object({
        resources: z.array(ResourceDefSchema).min(1),
        buildings: z.array(BuildingDefSchema),
        units: z.array(UnitDefSchema).default([]),
        /** Damage multiplier by attacker class, then target class. A missing entry means 1. */
        classDamage: z.record(id, z.record(id, z.number().nonnegative())).default({}),
        encounters: z.array(EncounterDefSchema).default([]),
        research: z.array(ResearchDefSchema).default([]),
        items: z.array(ItemDefSchema).default([]),
        roles: z.array(RoleDefSchema).default([]),
        commanders: z.array(CommanderDefSchema).default([]),
        vip: VipPackSchema.optional(),
        signIn: SignInPackSchema.optional(),
        chat: ChatPackSchema.optional(),
        notifications: NotificationPackSchema.optional(),
        base: BaseSettingsSchema.prefault({}),
        time: TimeSettingsSchema,
        profile: ProfileSchema,
        map: MapDefSchema.default(DEFAULT_MAP),
        events: z.array(EventTemplateSchema).default([]),
        quests: QuestPackSchema,
        matches: z.array(MatchFormatSchema).default([]),
        store: z.array(StoreOfferSchema).default([]),
        products: z.array(ProductSchema).default([]),
        drops: z.array(DropTableSchema).default([]),
    })
    .superRefine(validateContentPack);

export type ResourceDef = z.infer<typeof ResourceDefSchema>;
export type BuildingLevel = z.infer<typeof BuildingLevelSchema>;
export type BuildingDef = z.infer<typeof BuildingDefSchema>;
export type UnitDef = z.infer<typeof UnitDefSchema>;
export type ResearchLevel = z.infer<typeof ResearchLevelSchema>;
export type ResearchDef = z.infer<typeof ResearchDefSchema>;
/** One source of grants (base settings, a building or research level, later perks or items). */
export type GrantSource = z.infer<typeof GrantsSchema>;
/** Summed grants. An unset size cap stays null. */
export type Grants = {
    marches: number;
    marchSize: number | null;
    rallySize: number | null;
    garrisonCapacity: number | null;
    transfers: number;
    transferLoad: number | null;
    transferIntake: number | null;
    scouts: number;
    scoutDetail: number;
    antiScout: number;
    buildQueues: number;
    trainingQueues: number;
    researchQueues: number;
    shield: number;
    rename: 0 | 1;
};
export type AllianceRank = z.infer<typeof AllianceRankSchema>;
export type AllianceReward = z.infer<typeof AllianceRewardSchema>;
export type AllianceTitle = z.infer<typeof AllianceTitleSchema>;
export type AlliancePermission = (typeof ALLIANCE_PERMISSIONS)[number];
export type ItemEffect = z.infer<typeof ItemEffectSchema>;
export type ItemDef = z.infer<typeof ItemDefSchema>;
export type RoleDef = z.infer<typeof RoleDefSchema>;
export type CommanderDef = z.infer<typeof CommanderDefSchema>;
export type BaseEffect = z.infer<typeof BaseEffectSchema>;
export type TimeSettings = z.infer<typeof TimeSettingsSchema>;
export type VipPack = z.infer<typeof VipPackSchema>;
export type SignInPack = z.infer<typeof SignInPackSchema>;
export type ChatPack = z.infer<typeof ChatPackSchema>;
export type EncounterLevel = z.infer<typeof EncounterLevelSchema>;
export type EncounterDef = z.infer<typeof EncounterDefSchema>;
export type SpawnDef = z.infer<typeof SpawnDefSchema>;
export type NodeDef = z.infer<typeof NodeDefSchema>;
export type MapDef = z.infer<typeof MapDefSchema>;
export type EventTemplate = z.infer<typeof EventTemplateSchema>;
export type FactRule = z.infer<typeof FactRuleSchema>;
export type EventRule = EventTemplate["rules"][number];
export type EventTier = EventTemplate["tiers"][number];
export type Reward = z.infer<typeof RewardSchema>;
export type RankReward = EventTemplate["rankRewards"]["personal"][number];
export type QuestPack = z.infer<typeof QuestPackSchema>;
export type QuestDef = QuestPack["quests"][number];
export type QuestStep = QuestDef["steps"][number];
export type MatchFormat = z.infer<typeof MatchFormatSchema>;
export type StoreOffer = z.infer<typeof StoreOfferSchema>;
export type Product = z.infer<typeof ProductSchema>;
export type DropTable = z.infer<typeof DropTableSchema>;
export type DropEntry = z.infer<typeof DropEntrySchema>;
export type DropGuarantee = NonNullable<DropTable["guarantee"]>;
export type LevelRequirement = z.infer<typeof LevelRequirementSchema>;
export type Requirement = z.infer<typeof RequirementSchema>;
export type PurchaseRequirements = z.infer<typeof PurchaseRequirementsSchema>;
export type ContentPack = z.infer<typeof ContentPackSchema>;

/** The pack's files, already parsed from JSON. Every file but resources and buildings is optional. */
export type ContentPackFiles = {
    resources: unknown;
    buildings: unknown;
    /** Optional: a pack without units.json passes undefined. */
    units?: unknown;
    /** Optional: a pack without classDamage.json passes undefined. */
    classDamage?: unknown;
    /** Optional: a pack without encounters.json passes undefined. */
    encounters?: unknown;
    /** Optional: a pack without base.json passes undefined. */
    base?: unknown;
    /** Optional: a pack without profile.json uses the engine's profile defaults. */
    profile?: unknown;
    /** Optional: without time.json days start at midnight UTC and weeks on Monday. */
    time?: unknown;
    /** Optional: a pack without research.json passes undefined. */
    research?: unknown;
    /** Optional: a pack without items.json passes undefined. */
    items?: unknown;
    /** Optional: a pack without roles.json passes undefined. */
    roles?: unknown;
    /** Optional: a pack without commanders.json has no commanders. */
    commanders?: unknown;
    vip?: unknown;
    signIn?: unknown;
    /** Optional: a pack without chat.json has no chat. */
    chat?: unknown;
    /** Optional: a pack without notifications.json pushes nothing. */
    notifications?: unknown;
    /** Optional: a pack without map.json gets a 100 × 100 map with no spawns. */
    map?: unknown;
    /** Optional: a pack without events.json has no event templates. */
    events?: unknown;
    /** Optional: a pack without quests.json has no quests. */
    quests?: unknown;
    /** Optional: a pack without matches.json has no match formats. */
    matches?: unknown;
    /** Optional: a pack without store.json has no store offers. */
    store?: unknown;
    /** Optional: a pack without products.json has no receipt products. */
    products?: unknown;
    /** Optional: a pack without drops.json has no drop tables. */
    drops?: unknown;
};

/** For a kind whose entries come from several files: the file of each entry, in the same order. */
export type EntryFiles = Partial<Record<keyof ContentPackFiles, ReadonlyArray<string>>>;

/**
 * Validates already-parsed pack files. Reading them from disk is the caller's job (core does no I/O).
 *
 * Throws `INVALID_CONTENT_PACK`, listing every problem, for a pack that fails validation. A problem
 * in an entry that `entryFiles` knows names its file. Throws `HIDDEN_ODDS_FOR_SALE` for a valid
 * pack that sells a drop table whose chances it hides, and `PACK_RETIRED_REFERENCE`, listing each
 * place as `<from> → <retired id>`, for one whose live content depends on retired content.
 */
export function parseContentPack(
    files: ContentPackFiles,
    entryFiles: EntryFiles = {}
): ContentPack {
    const result = ContentPackSchema.safeParse(files);

    if (!result.success) {
        const issues = result.error.issues.map((issue) => {
            const file = fileOfEntry(issue.path, entryFiles);
            return file ? { ...issue, message: `${issue.message} (in ${file})` } : issue;
        });
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack:\n${z.prettifyError({ issues })}`
        );
    }

    requireOddsShownForSale(result.data);
    requireNoRetiredReferences(result.data);

    return result.data;
}

/** Throws `PACK_RETIRED_REFERENCE` when live content depends on retired content. */
function requireNoRetiredReferences(pack: ContentPack): void {
    const references = findRetiredReferences(pack);
    if (references.length > 0) {
        const lines = references.map(({ from, retired }) => `${from} → ${retired}`);
        throw ContentErrors.PACK_RETIRED_REFERENCE(
            `live content depends on retired content:\n${lines.join("\n")}`
        );
    }
}

/** The first number in the path of a problem is the entry's index: `["quests", "quests", 3]`. */
function fileOfEntry(path: ReadonlyArray<PropertyKey>, entryFiles: EntryFiles): string | undefined {
    const files = new Map(Object.entries(entryFiles)).get(String(path[0]));
    const index = path.find((key) => typeof key === "number");

    return index === undefined ? undefined : files?.[index];
}
