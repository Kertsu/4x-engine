import { z } from "zod";

import {
    FALLBACK_NAME_PREFIX,
    findBannedFallbackName,
    findBannedSuffixNumbers,
    SHORTEST_FALLBACK_LENGTH,
} from "../profile/base-profile.js";
import { PERCENT } from "../shared/percent.js";
import { HOURS_PER_DAY, SECONDS_PER_DAY } from "../shared/time.js";

/** Engine-owned ids are lowercase slugs. */
export const id = z.string().regex(/^[a-z0-9_-]+$/, "ids are lowercase slugs");
export const amounts = z.record(id, z.number().nonnegative());
/** Items spent with `cost`, `{ itemId: count }`. */
const itemCost = z.record(id, z.number().int().positive()).default({});
const buildHelpBonusSeconds = z.number().int().positive().optional();
/**
 * Set on an entry the game no longer offers: nothing new starts with it, and what players own,
 * run or earned of it keeps working (see `content/retired.ts`). Live content can't depend on it.
 */
const retired = z.boolean().optional();
/** What the entry adds to a base's power (see `power/power.ts`); a level's is its whole worth. */
const power = z.number().nonnegative().default(0);
/**
 * When a retired entry was retired (see `content/retired-times.ts`). The server sets it once its
 * pack is active; a pack can't, since JSON has no dates.
 */
const retiredAt = z.date({ error: "retiredAt is set by the server, not the pack" }).optional();

/**
 * Checks an object with `key` against `withKey` and anything else against `withoutKey`. A union
 * would report a problem deep inside either one only as "invalid input" at the whole value.
 */
function eitherByKey<WithKey extends z.ZodType, WithoutKey extends z.ZodType>(
    key: string,
    withKey: WithKey,
    withoutKey: WithoutKey
) {
    return z.unknown().transform((value, ctx): z.infer<WithKey> | z.infer<WithoutKey> => {
        const hasKey = typeof value === "object" && value !== null && key in value;
        const result = (hasKey ? withKey : withoutKey).safeParse(value);

        if (!result.success) {
            for (const { path, message } of result.error.issues) {
                ctx.addIssue({ code: "custom", path: [...path], message });
            }
            return z.NEVER;
        }

        return result.data;
    });
}

const resourceFields = {
    id,
    starting: z.number().nonnegative().default(0),
    retired,
};

export const ResourceDefSchema = z.discriminatedUnion("premium", [
    z.object({
        ...resourceFields,
        premium: z.literal(false).optional(),
        defaultStorage: z.number().nonnegative(),
    }),
    z.object({
        ...resourceFields,
        premium: z.literal(true),
        defaultStorage: z
            .never({ error: "premium resources cannot set defaultStorage" })
            .optional(),
    }),
]);

/**
 * Capacities the engine understands, granted by the base settings and by building levels and
 * summed over every source. Unknown keys fail validation, so a typo never silently grants nothing.
 */
export const GrantsSchema = z.strictObject({
    /** Marches that may be out at once. */
    marches: z.number().int().nonnegative().optional(),
    /**
     * Most units in total one march may carry. If no source sets it, marches have no size cap;
     * once any source does, the cap is the sum of the sources that set it.
     */
    marchSize: z.number().int().nonnegative().optional(),
    rallySize: z.number().int().nonnegative().optional(),
    garrisonCapacity: z.number().int().nonnegative().optional(),
    transfers: z.number().int().nonnegative().optional(),
    transferLoad: z.number().int().nonnegative().optional(),
    /** Most resources in total, after tax, that may be sent to the base on one game day. */
    transferIntake: z.number().int().nonnegative().optional(),
    scouts: z.number().int().nonnegative().optional(),
    scoutDetail: z.number().int().nonnegative().optional(),
    antiScout: z.number().int().nonnegative().optional(),
    /** Build jobs that may run at once. */
    buildQueues: z.number().int().nonnegative().optional(),
    /** Training jobs that may run at once in each training building. */
    trainingQueues: z.number().int().nonnegative().optional(),
    /** Research jobs that may run at once. */
    researchQueues: z.number().int().nonnegative().optional(),
    /** While the sum is above 0, attacks on the base find no target (usually from a perk). */
    shield: z.number().int().nonnegative().optional(),
    rename: z.union([z.literal(0), z.literal(1)]).optional(),
});

const cosmetic = z.strictObject({ id, default: z.boolean().default(false) });
const namePattern = z
    .string()
    .min(1)
    .transform((source, ctx) => {
        try {
            return new RegExp(source, "iu");
        } catch {
            ctx.issues.push({
                code: "custom",
                message: "invalid regular expression",
                input: source,
            });
            return z.NEVER;
        }
    });

export const ProfileSchema = z
    .strictObject({
        avatars: z.array(cosmetic).refine((avatars) => avatars.some((avatar) => avatar.default), {
            message: "at least one default avatar is required",
        }),
        frames: z.array(cosmetic).default([]),
        // The limits must allow the shortest fallback name, `Base-` and one id character. The
        // checks of the names below need that, so they only run when it holds.
        nameMinLength: z
            .number()
            .int()
            .positive()
            .max(SHORTEST_FALLBACK_LENGTH, {
                abort: true,
                error: `must be at most ${SHORTEST_FALLBACK_LENGTH}, the length of "${FALLBACK_NAME_PREFIX}" and one id character`,
            })
            .default(3),
        nameMaxLength: z
            .number()
            .int()
            .min(SHORTEST_FALLBACK_LENGTH, {
                abort: true,
                error: `must be at least ${SHORTEST_FALLBACK_LENGTH}, the length of "${FALLBACK_NAME_PREFIX}" and one id character`,
            })
            .default(16),
        mottoMaxLength: z.number().int().positive().optional(),
        bannedNamePatterns: z.array(namePattern).default([]),
        renameCost: z
            .strictObject({ resources: amounts.default({}), items: itemCost })
            .prefault({}),
        renameCooldownSeconds: z.number().int().nonnegative().default(0),
        /** The building whose level is the base's level, where other players see one. */
        levelBuildingId: id.optional(),
    })
    .refine((profile) => findBannedFallbackName(profile.bannedNamePatterns) === null, {
        path: ["bannedNamePatterns"],
        message: `must not match "${FALLBACK_NAME_PREFIX}0" to "${FALLBACK_NAME_PREFIX}f", the shortest fallback names`,
    })
    .superRefine((profile, ctx) => {
        const banned = findBannedSuffixNumbers(profile);
        if (banned) {
            ctx.addIssue({
                code: "custom",
                path: ["bannedNamePatterns"],
                message: `must allow a clash name with a ${banned.kind} number (${banned.from} to ${banned.to}) for "${banned.name}"`,
            });
        }
    })
    .prefault({ avatars: [{ id: "default", default: true }] });

/** Every queue holds one job unless a pack says otherwise; other sources add to these. */
export const QUEUE_DEFAULTS = { buildQueues: 1, trainingQueues: 1, researchQueues: 1 };

/** A percentage bonus to one combat stat, optionally limited by unit class or combat context. */
export const CombatModifierSchema = z.strictObject({
    stat: z.enum(["hp", "atk", "def", "speed"]),
    percent: z.number(),
    class: id.optional(),
    when: z.enum(["always", "attacking", "defending", "rallying", "garrisoning"]).optional(),
});

/**
 * The largest `percent` of one effect. With it, no sum of a pack's effects can become Infinity,
 * and neither can a capacity scaled by them.
 */
export const MAX_EFFECT_PERCENT = 1_000_000;

const effectPercent = z.number().max(MAX_EFFECT_PERCENT, {
    error: `percent is at most ${MAX_EFFECT_PERCENT}`,
});
/** A change by a percent: at least -100, which leaves nothing. */
const changePercent = effectPercent.min(-PERCENT);

/**
 * Effects beyond grants and modifiers, from roles, VIP levels, building levels and research
 * levels. The set is fixed, like item effects: an unknown `type` fails validation.
 */
export const BaseEffectSchema = z.discriminatedUnion("type", [
    /** Raises how much the base's marches carry home from a base they plunder. */
    z.strictObject({ type: z.literal("load"), percent: changePercent }),
    /**
     * Speeds up how fast the base's marches gather at a node: at every node, or with `resource`
     * only at nodes of that resource.
     */
    z.strictObject({
        type: z.literal("gatherSpeed"),
        percent: changePercent,
        resource: id.optional(),
    }),
    z.strictObject({ type: z.literal("transferTax"), percent: effectPercent }),
    z.strictObject({ type: z.literal("transferSpeed"), percent: changePercent }),
    z.strictObject({ type: z.literal("scoutSpeed"), percent: changePercent }),
    /** Scales the summed `hospital.capacity` of the base's buildings. */
    z.strictObject({ type: z.literal("hospitalCapacity"), percent: changePercent }),
    /** Scales the base's summed `transferLoad` grant; an uncapped load stays uncapped. */
    z.strictObject({ type: z.literal("transferLoad"), percent: changePercent }),
]);

const effects = z.array(BaseEffectSchema).default([]);

export const LevelRequirementSchema = z.union(
    [
        /** `count` instances at `level` or higher, 1 when omitted (kept omitted, as written). */
        z.strictObject({
            buildingId: id,
            level: z.number().int().positive(),
            count: z.number().int().positive().optional(),
        }),
        z.strictObject({ researchId: id, level: z.number().int().positive() }),
    ],
    { error: "expected { buildingId, level } or { researchId, level }" }
);

const AnyOfRequirementSchema = z.strictObject({ anyOf: z.array(LevelRequirementSchema).min(2) });

/** One entry of any list of requirements: a level, or alternatives of which one is enough. */
export const RequirementSchema = eitherByKey(
    "anyOf",
    AnyOfRequirementSchema,
    LevelRequirementSchema
);

const requires = z.array(RequirementSchema).default([]);

/** levels[i] describes research level i + 1: what it costs and what it gives once finished. */
export const ResearchLevelSchema = z.object({
    cost: amounts.default({}),
    itemCost,
    researchSeconds: z.number().int().nonnegative(),
    storage: z.never({ error: "research cannot grant resource storage" }).optional(),
    requires,
    /** Capacities this level grants while it is the research's current level. */
    grants: GrantsSchema.default({}),
    /** Combat modifiers for the base's marches while this is the current level. */
    modifiers: z.array(CombatModifierSchema).default([]),
    /** Effects that add to the base's while this is the current level. */
    effects,
    buildHelpBonusSeconds,
    power,
});

export const ResearchDefSchema = z.object({
    id,
    /** Opaque group id, for clients that show research in tabs or trees. The engine ignores it. */
    tab: id.optional(),
    levels: z.array(ResearchLevelSchema).min(1),
    retired,
});

/** levels[i] describes level i + 1: what it costs to reach and what it yields once built. */
export const BuildingLevelSchema = z.object({
    cost: amounts.default({}),
    itemCost,
    buildSeconds: z.number().int().nonnegative(),
    productionPerHour: amounts.default({}),
    /** Inputs used while the building runs. If any input is empty the building stops entirely. */
    consumptionPerHour: amounts.default({}),
    /** Settled levels the base must have before this level can be started. */
    requires,
    storage: amounts.default({}),
    /** Amounts an attacking base can't take while this is the building's current level. */
    protected: amounts.default({}),
    /**
     * Most units one training job may hold when a unit trains here; the built instances of the
     * building add up. A built instance whose level omits it lifts the limit.
     */
    trainCapacity: z.number().int().positive().optional(),
    /**
     * While this is an instance's current level, `woundedPercent` % of the base's combat losses
     * are wounded instead of killed, up to `capacity` wounded at once. Capacities of every built
     * instance add up, and `hospitalCapacity` effects scale the sum. One building's percent is its
     * highest instance's; different buildings' percents add up, capped at 100. No hospital means
     * every loss is permanent.
     */
    hospital: z
        .object({
            capacity: z.number().int().nonnegative(),
            woundedPercent: z.number().min(0).max(PERCENT),
        })
        .optional(),
    /** Capacities this level grants while it is the building's current level. */
    grants: GrantsSchema.default({}),
    modifiers: z.array(CombatModifierSchema).default([]),
    /** Effects that add to the base's while this is the building's current level. */
    effects,
    buildHelpBonusSeconds,
    power,
});

/** Healing costs this percent of a unit's trainCost and trainSeconds unless a pack says otherwise. */
export const DEFAULT_HEAL_PERCENT = 50;

export const DEFAULT_HEAL = {
    costPercent: DEFAULT_HEAL_PERCENT,
    timePercent: DEFAULT_HEAL_PERCENT,
};

/** What an alliance rank may let its holders do; the leader can always do all of them. */
export const ALLIANCE_PERMISSIONS = [
    "approveRequests",
    "kick",
    "postAnnouncements",
    "editIdentity",
    "editJoinSettings",
    "invite",
] as const;

/** How long an invite to an alliance waits for an answer unless a pack says otherwise: 7 days. */
export const DEFAULT_ALLIANCE_INVITE_SECONDS = 604_800;

/** The longest a pack may let an invite wait: a year. */
export const MAX_ALLIANCE_INVITE_SECONDS = 31_536_000;

/** How many invites of one alliance may wait at once unless a pack says otherwise. */
export const DEFAULT_ALLIANCE_INVITE_LIMIT = 50;

/** The most a pack may set: a disband locks the base of each invite. */
export const MAX_ALLIANCE_INVITE_LIMIT = 1000;

/** Ten years: longer than any game needs, and short enough that every end is a valid time. */
export const MAX_BEGINNER_PROTECTION_SECONDS = 315_360_000;

export const AllianceRewardSchema = z
    .strictObject({
        intervalSeconds: z.number().int().positive(),
        resources: z.record(id, z.number().int().positive()).default({}),
        items: z.record(id, z.number().int().positive()).default({}),
    })
    .refine(
        ({ resources, items }) => Object.keys(resources).length + Object.keys(items).length > 0,
        "a reward must grant resources or items"
    );

/**
 * One alliance rank. Ranks are listed lowest first; the leader is a single seat above them all.
 * Display names belong to the client.
 */
export const AllianceRankSchema = z.object({
    id,
    /** Most members one alliance may have at this rank; no cap if unset. */
    cap: z.number().int().positive().optional(),
    /**
     * Actions this rank can take: decide join requests, kick lower ranks, post announcements,
     * change the alliance's name and tag, change who may join it, or invite bases to it.
     */
    permissions: z.array(z.enum(ALLIANCE_PERMISSIONS)).default([]),
    reward: AllianceRewardSchema.optional(),
});

/** A seat the leader gives to a member, such as an officer post. */
export const AllianceTitleSchema = z.object({
    id,
    /** How many members one alliance may give it at once. */
    seats: z.number().int().positive(),
    /** The rank a holder needs at least; any rank if unset. */
    minRank: id.optional(),
    reward: AllianceRewardSchema.optional(),
});

/** Settings for every base in the game. */
export const BaseSettingsSchema = z.object({
    /** Default capacities before any building. Queue counts default to 1 each. */
    grants: GrantsSchema.default({ marches: 1 }).transform((g) => ({ ...QUEUE_DEFAULTS, ...g })),
    /**
     * New bases can't be attacked or scouted until the first of: `seconds` after the founding,
     * `untilBuilding` finishing its level, or their own first act against another base. No
     * protection if unset.
     */
    beginnerProtection: z
        .strictObject({
            seconds: z.number().int().positive().max(MAX_BEGINNER_PROTECTION_SECONDS),
            untilBuilding: z
                .strictObject({ buildingId: id, level: z.number().int().positive() })
                .optional(),
        })
        .optional(),
    rallyWaitSeconds: z.array(z.number().int().positive()).min(1).optional(),
    transferTaxPercent: z.number().min(0).max(PERCENT).default(0),
    transferSpeed: z.number().positive().optional(),
    scoutSpeed: z.number().positive().optional(),
    scoutCost: amounts.default({}),
    /** Healing a wounded unit costs these percents of its trainCost and trainSeconds. */
    heal: z
        .object({
            costPercent: z.number().nonnegative().default(DEFAULT_HEAL_PERCENT),
            timePercent: z.number().nonnegative().default(DEFAULT_HEAL_PERCENT),
        })
        .default(DEFAULT_HEAL),
    /** Most bases one alliance may hold; no cap if unset. */
    allianceSize: z.number().int().positive().optional(),
    /**
     * Seconds after a base's alliance stint ends (it left, was kicked, or the alliance
     * disbanded) before it may found, ask to join or join an alliance; no wait if unset.
     */
    allianceCooldownSeconds: z.number().int().positive().optional(),
    /** How long an invite to an alliance waits for an answer before it expires. */
    allianceInviteSeconds: z
        .number()
        .int()
        .positive()
        .max(MAX_ALLIANCE_INVITE_SECONDS)
        .default(DEFAULT_ALLIANCE_INVITE_SECONDS),
    /** Most invites of one alliance that may wait for an answer at once. */
    allianceInviteLimit: z
        .number()
        .int()
        .positive()
        .max(MAX_ALLIANCE_INVITE_LIMIT)
        .default(DEFAULT_ALLIANCE_INVITE_LIMIT),
    /** Alliance ranks, lowest first. None: the leader alone can do anything. */
    allianceRanks: z.array(AllianceRankSchema).default([]),
    allianceTitles: z.array(AllianceTitleSchema).default([]),
    /** How long a completed rank or title reward remains claimable. Required for rewarded seats. */
    allianceRewardExpirySeconds: z.number().int().positive().optional(),
    allianceBuildHelp: z
        .strictObject({
            secondsPerHelp: z.number().int().positive(),
            maxHelpers: z.number().int().positive(),
        })
        .optional(),
    /**
     * Alliance tags: a short code shown with member names. Set, every alliance needs one; unset,
     * the game has none. Changing the tag or name waits `changeCooldownSeconds` (none if unset)
     * and costs the acting base `changeCost`.
     */
    allianceTag: z
        .strictObject({
            minLength: z.number().int().positive(),
            maxLength: z.number().int().positive(),
            changeCooldownSeconds: z.number().int().positive().optional(),
            changeCost: z
                .strictObject({
                    resources: z.record(id, z.number().int().positive()).default({}),
                    items: itemCost,
                })
                .prefault({}),
        })
        .refine((tag) => tag.minLength <= tag.maxLength, {
            path: ["maxLength"],
            message: "must be at least minLength",
        })
        .optional(),
});

/** One instance a building may have; its `requires` must be met to build it (the 0→1 upgrade). */
export const BuildingSlotSchema = z.strictObject({ requires });

export const BuildingDefSchema = z.object({
    id,
    /** Applies to slot 0 only; the other slots start unbuilt. */
    startingLevel: z.number().int().nonnegative().default(0),
    levels: z.array(BuildingLevelSchema).min(1),
    /** The instances a base may build, numbered from 0. Omitted means one open slot. */
    slots: z.array(BuildingSlotSchema).min(1).optional(),
    retired,
});

export const UnitDefSchema = z.object({
    id,
    /** Cost of one unit; training `count` units costs `count` times this. */
    trainCost: amounts.default({}),
    /** Items per unit, spent with trainCost. */
    itemCost,
    /** Seconds per unit; a job of `count` units takes `count` times this. */
    trainSeconds: z.number().int().positive(),
    /** Building that must be at level 1 or higher to train this unit. */
    trainedIn: id,
    /** Settled levels the base must have before training can start. */
    requires,
    /** Opaque combat class id, used by the pack's `classDamage` table and by modifiers. */
    class: id.optional(),
    /** Combat stats per unit. Optional: a unit without them can be trained but cannot fight. */
    stats: z
        .object({
            hp: z.number().positive(),
            atk: z.number().nonnegative(),
            /** Damage taken is multiplied by 100 / (100 + def). */
            def: z.number().nonnegative().default(0),
            /** Within a round, faster stacks strike first; equal speeds strike together. */
            speed: z.number().nonnegative().default(0),
            /** Resources one unit carries home when it plunders a base. Not a combat stat. */
            load: z.number().nonnegative().default(0),
        })
        .optional(),
    power,
    retired,
});

/**
 * What using an item does. The set is fixed: the engine only understands these, and an unknown
 * `type` fails validation.
 */
export const ItemEffectSchema = z.discriminatedUnion("type", [
    z
        .strictObject({
            type: z.literal("unlock"),
            avatar: id.optional(),
            frame: id.optional(),
            commander: id.optional(),
        })
        .transform(({ type, ...unlocks }, ctx) => {
            const [unlock, ...others] = (["avatar", "frame", "commander"] as const).flatMap(
                (slot) => {
                    const unlocked = unlocks[slot];
                    return unlocked === undefined ? [] : [{ type, slot, id: unlocked }];
                }
            );
            if (unlock && others.length === 0) {
                return unlock;
            }
            ctx.issues.push({
                code: "custom",
                message: "an unlock needs exactly one avatar, frame or commander",
                input: unlocks,
            });
            return z.NEVER;
        }),
    /** Adds resources, up to the storage caps. */
    z.strictObject({ type: z.literal("resources"), amounts }),
    z.strictObject({ type: z.literal("vipPoints"), amount: z.number().int().positive() }),
    /** Adds experience to the commander it targets, up to the cap of its stars. */
    z.strictObject({ type: z.literal("commanderXp"), amount: z.number().int().positive() }),
    /** Rolls once on the drop table `drop` for each item used. */
    z.strictObject({ type: z.literal("drop"), drop: id }),
    /** Ends one running job in `queue` (or any queue) `seconds` sooner, but never before now. */
    z.strictObject({
        type: z.literal("speedup"),
        seconds: z.number().int().positive(),
        queue: z.enum(["build", "training", "heal", "research", "any"]),
    }),
    /**
     * Applies timed effects for `seconds`. Using a perk whose `group` (default:
     * the item id) is already active restarts it instead of stacking or extending.
     */
    z
        .strictObject({
            type: z.literal("perk"),
            seconds: z.number().int().positive(),
            group: id.optional(),
            grants: GrantsSchema.default({}),
            modifiers: z.array(CombatModifierSchema).default([]),
            buildHelpBonusSeconds,
        })
        .refine(
            (perk) =>
                Object.keys(perk.grants).length > 0 ||
                perk.modifiers.length > 0 ||
                perk.buildHelpBonusSeconds !== undefined,
            "a perk needs grants, modifiers, or a build help bonus"
        ),
]);

export const ItemDefSchema = z.object({ id, effect: ItemEffectSchema, retired });

/**
 * An account class: a base picks one. Its `grants` add to the base's like a building's, and
 * its `modifiers` apply to the base's units in every fight, filtered by `when`.
 */
export const RoleDefSchema = z.object({
    id,
    grants: GrantsSchema.default({}),
    modifiers: z.array(CombatModifierSchema).default([]),
    effects,
    retired,
});

/** A tier's or other one-off reward: resources and items, at least one of them. */
export const RewardSchema = z
    .strictObject({
        resources: z.record(id, z.number().int().positive()).default({}),
        items: z.record(id, z.number().int().positive()).default({}),
    })
    .refine(
        ({ resources, items }) => Object.keys(resources).length + Object.keys(items).length > 0,
        "a reward must grant resources or items"
    );

/**
 * One possible outcome of a roll on a drop table, picked for its `weight` out of the sum of the
 * table's weights. Its reward may be empty, for a roll that gives nothing.
 */
export const DropEntrySchema = z.strictObject({
    id,
    weight: z.number().int().min(1),
    reward: z.strictObject({
        resources: z.record(id, z.number().int().positive()).default({}),
        items: z.record(id, z.number().int().positive()).default({}),
    }),
});

/**
 * The most rolls a guarantee may wait for: a base's count of rolls without one of its entries is
 * stored as a 32-bit integer.
 */
export const MAX_GUARANTEE_WITHIN = 2 ** 31 - 1;

/**
 * At least one of `entries` within `within` rolls in a row. Whose rolls count together: each
 * item's on their own (`"separate"`), or all that roll on the table (`"shared"`).
 */
export const DropGuaranteeSchema = z.strictObject({
    within: z.number().int().min(2).max(MAX_GUARANTEE_WITHIN),
    entries: z.array(id).min(1, "a guarantee names at least one entry"),
    count: z.enum(["separate", "shared"]).default("separate"),
});

/** A named list of rewards with their chances. `showOdds: false` keeps its chances from players. */
export const DropTableSchema = z.strictObject({
    id,
    showOdds: z.boolean().default(true),
    entries: z.array(DropEntrySchema).min(1, "a drop table needs at least one entry"),
    guarantee: DropGuaranteeSchema.optional(),
});

/** The places in a march that a commander can take. */
export const COMMANDER_SLOTS = ["leader", "companion"] as const;

/** `{ itemId: count }` with at least one item. */
const someItems = z
    .record(id, z.number().int().positive())
    .refine((items) => Object.keys(items).length > 0, "at least one item is required");

/** levels[i] describes level i + 1 of a commander, and the experience in all that it takes. */
const CommanderLevelSchema = z.strictObject({ xp: z.number().int().nonnegative() });

/** stars[i] describes star i + 1 of a commander. Each has the first; the others are paid for. */
const CommanderStarSchema = z.strictObject({
    itemCost: someItems.optional(),
    /** Resources spent with itemCost. */
    cost: amounts.default({}),
    /** The highest level a commander reaches with this star. */
    maxLevel: z.number().int().positive(),
});

/** A commander that bases can own, each at most once. */
export const CommanderDefSchema = z.strictObject({
    id,
    slots: z
        .array(z.enum(COMMANDER_SLOTS))
        .min(1, "a commander needs at least one slot")
        .refine((slots) => new Set(slots).size === slots.length, "a slot is named twice"),
    /** Lets a player unlock it for these items. */
    synthesize: z.strictObject({ itemCost: someItems }).optional(),
    /** What a base that owns it already gets when it uses an item that unlocks it. */
    duplicateItems: someItems.optional(),
    /** Without them it has one level. */
    levels: z
        .array(CommanderLevelSchema)
        .min(1)
        .default([{ xp: 0 }]),
    /** Without them it has one star, and reaches every level with it. */
    stars: z.array(CommanderStarSchema).min(1).optional(),
    retired,
});

const VipLevelSchema = z.strictObject({
    points: z.number().int().nonnegative(),
    grants: GrantsSchema.default({}),
    modifiers: z.array(CombatModifierSchema).default([]),
    effects,
    dailyReward: RewardSchema.optional(),
});

export const VipPackSchema = z.strictObject({
    levels: z.array(VipLevelSchema).min(1),
    /** Whether other players see a base's level. Its points stay its owner's either way. */
    public: z.boolean().default(false),
    dayResetHourUtc: z
        .never({ error: "dayResetHourUtc moved to time.json; set dayStartsAtHourUtc there" })
        .optional(),
    pointsPerPremiumSpent: z.record(id, z.number().int().nonnegative()).default({}),
});

export const SignInPackSchema = z.strictObject({
    days: z
        .array(
            z.strictObject({
                reward: RewardSchema.optional(),
                vipPoints: z.number().int().positive().optional(),
            })
        )
        .min(1),
    graceDays: z.number().int().nonnegative().default(0),
    afterLast: z.enum(["repeatLast", "cycle"]).default("repeatLast"),
});

/** levels[i] describes level i + 1 of an encounter. */
export const EncounterLevelSchema = z.object({
    /** Defending army, `{ unitId: count }`. Every unit must exist and have combat stats. */
    army: z
        .record(id, z.number().int().positive())
        .refine((a) => Object.keys(a).length > 0, "an encounter level needs at least one unit"),
    /** Resources the attacker brings home after a win. */
    reward: amounts.default({}),
    /** Items the attacker brings home after a win, `{ itemId: count }`. */
    items: z.record(id, z.number().int().positive()).default({}),
    rallyOnly: z.boolean().optional(),
    rallyReward: RewardSchema.optional(),
});

/**
 * A hostile army bases can march to and fight (PvE). Each game names and themes its own.
 * The number of levels is the pack's max level. Encounters are placed on the map by spawns.
 */
export const EncounterDefSchema = z.object({
    id,
    levels: z.array(EncounterLevelSchema).min(1),
});

const coord = z.number().int().nonnegative();

/** One encounter at one level on one tile. Defeated, it is gone for `respawnSeconds`. */
export const SpawnDefSchema = z.object({
    id,
    encounterId: id,
    level: z.number().int().positive(),
    x: coord,
    y: coord,
    respawnSeconds: z.number().int().nonnegative(),
});

/**
 * A resource node: `amount` of one resource that marches gather at `ratePerHour`. Its pool is
 * shared by every march; once a march carries the last of it away it refills after
 * `respawnSeconds`.
 */
export const NodeDefSchema = z.object({
    id,
    resource: id,
    /** Opaque to gathering; facts record it, so events can score richer nodes higher. */
    level: z.number().int().positive().default(1),
    amount: z.number().positive(),
    ratePerHour: z.number().positive(),
    x: coord,
    y: coord,
    respawnSeconds: z.number().int().nonnegative(),
});

/** A rectangular grid of integer tiles, 0 ≤ x < width and 0 ≤ y < height. */
export const MapDefSchema = z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** One-way travel time per tile of straight-line distance. */
    secondsPerTile: z.number().positive(),
    /** A base covers baseSize × baseSize tiles, on blocks aligned to multiples of it. */
    baseSize: z.number().int().positive().default(2),
    /**
     * The most tiles one map request may cover, counted after the rectangle is clamped to the map.
     * Absent: no cap. A request for the whole map counts the whole map.
     */
    maxViewportArea: z.number().int().positive().optional(),
    spawns: z.array(SpawnDefSchema).default([]),
    nodes: z.array(NodeDefSchema).default([]),
});

export const DEFAULT_MAP = {
    width: 100,
    height: 100,
    secondsPerTile: 10,
    baseSize: 2,
    spawns: [],
    nodes: [],
};

export const PurchaseRequirementsSchema = z.strictObject({
    levels: requires,
    vipLevel: z.number().int().nonnegative().optional(),
});

/** The most code points a pack may allow in one chat message. */
export const MAX_CHAT_LENGTH = 2000;
/** The most messages a pack may keep in one chat channel. */
export const MAX_CHAT_KEEP = 5000;
/** Code points in one chat message when the pack doesn't say. */
export const DEFAULT_CHAT_LENGTH = 500;
/** Seconds a base waits between two posts in one channel when the pack doesn't say. */
export const DEFAULT_CHAT_POST_INTERVAL_SECONDS = 5;

/**
 * The rules of one kind of chat channel: how long a message may be in code points, how many
 * seconds a base waits between two posts in one channel, how many of the newest messages a
 * channel keeps, and what a base needs to post (reading needs nothing).
 */
function chatKindSchema(defaultKeep: number) {
    return z.strictObject({
        maxLength: z.number().int().positive().max(MAX_CHAT_LENGTH).default(DEFAULT_CHAT_LENGTH),
        postIntervalSeconds: z
            .number()
            .int()
            .nonnegative()
            .default(DEFAULT_CHAT_POST_INTERVAL_SECONDS),
        keep: z.number().int().positive().max(MAX_CHAT_KEEP).default(defaultKeep),
        requires: PurchaseRequirementsSchema.optional(),
    });
}

/** The kept messages of a world channel when chat.json doesn't say. */
export const DEFAULT_WORLD_CHAT_KEEP = 200;
/** The kept messages of an alliance channel when chat.json doesn't say. */
export const DEFAULT_ALLIANCE_CHAT_KEEP = 500;
/** The kept messages of a direct thread when chat.json doesn't say. */
export const DEFAULT_DIRECT_CHAT_KEEP = 200;

/**
 * chat.json: each kind of channel a pack lists is open, the others aren't. Later kinds and
 * settings (`filter`, `match`, an alliance's `systemMessages`) join this object.
 */
export const ChatPackSchema = z.strictObject({
    world: chatKindSchema(DEFAULT_WORLD_CHAT_KEEP).optional(),
    alliance: chatKindSchema(DEFAULT_ALLIANCE_CHAT_KEEP).optional(),
    direct: chatKindSchema(DEFAULT_DIRECT_CHAT_KEEP).optional(),
});

/**
 * An instant in the pack, such as an `availableFrom`: an ISO time with its zone, `Z` or an offset
 * such as `+02:00`. A time without a zone, or one that doesn't exist, stops the boot.
 */
const isoTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

/** The game period after which a purchase limit starts again; without one it holds for good. */
export const LimitResetsSchema = z.enum(["daily", "weekly", "monthly"]);

/**
 * An offer in the store: `price` of `currency` (a resource or an item the base holds) buys
 * `reward`. `limit` caps how often one base may buy it, per game period with `limitResets`;
 * `availableFrom` and `availableUntil` (ISO times, the end exclusive) bound when it can be bought.
 */
export const StoreOfferSchema = z.strictObject({
    id,
    currency: id,
    price: z.number().int().positive(),
    reward: RewardSchema,
    limit: z.number().int().positive().optional(),
    limitResets: LimitResetsSchema.optional(),
    requires: PurchaseRequirementsSchema.optional(),
    availableFrom: isoTime.optional(),
    availableUntil: isoTime.optional(),
    retired,
});

/**
 * How long a receipt can still use a reservation, from when it was last made: 7 days. A
 * reservation may not last longer, or a receipt paid while it holds its slot would be flagged.
 */
export const RESERVATION_MATCH_SECONDS = 7 * SECONDS_PER_DAY;

/**
 * A real-money product a store sells. `limit` and `requires` gate reservations, never receipts;
 * the limit holds per game period with `limitResets`, which needs one. `reservationSeconds` is
 * how long a reservation holds a slot (DEFAULT_RESERVATION_SECONDS), at most
 * RESERVATION_MATCH_SECONDS. Before `availableFrom` (an ISO time) the product isn't started: it
 * is hidden and can't be reserved, but a receipt for it still grants.
 */
export const ProductSchema = z.strictObject({
    id: z.string().min(1),
    reward: RewardSchema,
    limit: z.number().int().positive().optional(),
    limitResets: LimitResetsSchema.optional(),
    requires: PurchaseRequirementsSchema.optional(),
    reservationSeconds: z.number().int().positive().max(RESERVATION_MATCH_SECONDS).optional(),
    availableFrom: isoTime.optional(),
    retired,
});

const factValue = z.union([z.string(), z.number()]);

/**
 * Which facts a rule counts, by attribute, all ANDed: a scalar matches exactly, an array
 * matches one of its values, and `{ min?, max? }` is an inclusive number range.
 */
const FactFilterSchema = z.union([
    factValue,
    z.array(factValue).min(1),
    z.strictObject({ min: z.number().optional(), max: z.number().optional() }),
]);

/**
 * What a rule's points are multiplied by in each scope: a base's own (`personal`), its
 * alliance's (`alliance`) and its world's (`world`). A missing scope keeps the template's, which
 * defaults to 1.
 */
export const EventScopesSchema = z.strictObject({
    personal: z.number().nonnegative().optional(),
    alliance: z.number().nonnegative().optional(),
    world: z.number().nonnegative().optional(),
});

/**
 * `points` is flat per fact, or `floor(fact[per] / each) × points`, floored per fact.
 */
export const FactRuleSchema = z.strictObject({
    on: z.string(),
    where: z.record(z.string(), FactFilterSchema).default({}),
    points: z.union([
        z.number().int().positive(),
        z.strictObject({
            per: z.string(),
            each: z.number().positive().default(1),
            points: z.number().int().positive(),
        }),
    ]),
});

/** Events also weight each rule by scope, flooring again per fact. */
export const EventRuleSchema = FactRuleSchema.extend({ scopes: EventScopesSchema.default({}) });

/**
 * A tier: reached at `points` (the base's own, or its alliance's), it grants `reward` once to
 * each base. Listed lowest first.
 */
export const EventTierSchema = z.strictObject({
    points: z.number().int().positive(),
    reward: RewardSchema,
});

/** A reward for every rank from `from` to `to` (inclusive, 1 is first) on a window's leaderboard. */
export const RankRewardSchema = z.strictObject({
    from: z.number().int().positive(),
    to: z.number().int().positive(),
    reward: RewardSchema,
});

/**
 * How a match between worlds pays: one window per entry, whose winner gets that many victory
 * points (say `[1, 1, 1, 1, 1, 1, 3]` for a week with a heavier last day).
 */
export const MatchFormatSchema = z.strictObject({
    id,
    victoryPoints: z.array(z.number().int().nonnegative()).min(1),
});

/**
 * A timed event's template. Windows (when it runs) live in the database; the template says how
 * facts score and what tiers pay.
 */
export const EventTemplateSchema = z.strictObject({
    id,
    /** A window's default length. */
    durationSeconds: z.number().int().positive(),
    /** How long after a window ends its tiers can still be claimed. */
    claimSeconds: z.number().int().nonnegative().default(0),
    /**
     * How long after a window ends its rankings freeze, giving bases time to settle the work that
     * landed before the end, and refunds time to arrive.
     */
    settleSeconds: z.number().int().nonnegative().default(0),
    /** Building or research levels a base needs, when a fact happens, for it to score. */
    requires,
    /** Each scope's coefficient for every rule that doesn't set its own. */
    scopes: EventScopesSchema.default({}),
    rules: z.array(EventRuleSchema).min(1),
    tiers: z.array(EventTierSchema).default([]),
    /** Reached by the alliance's points; each member claims its own copy. */
    allianceTiers: z.array(EventTierSchema).default([]),
    /**
     * Won when a window's rankings freeze, by rank: `personal` by each ranked base, `alliance` by
     * each member (at `endsAt`) of a ranked alliance, as one prize per base. Ranges are listed best
     * rank first.
     */
    rankRewards: z
        .strictObject({
            personal: z.array(RankRewardSchema).default([]),
            alliance: z.array(RankRewardSchema).default([]),
        })
        .default({ personal: [], alliance: [] }),
    /** How many days after the freeze its prizes can be claimed. Left out, they wait for good. */
    prizeExpiresDays: z.number().int().positive().optional(),
    retired,
    retiredAt,
});

export const WEEKDAYS = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
] as const;

/** When a new day and week start, for everything in the game that counts in days. */
export const TimeSettingsSchema = z
    .strictObject({
        dayStartsAtHourUtc: z.number().int().nonnegative().lt(HOURS_PER_DAY).default(0),
        weekStartsOn: z.enum(WEEKDAYS).default("monday"),
    })
    .prefault({});

const stepReward = { reward: RewardSchema, activity: z.number().int().nonnegative().default(0) };

const QuestStepSchema = eitherByKey(
    "reach",
    z.strictObject({ ...stepReward, reach: z.array(RequirementSchema).min(1) }),
    z.strictObject({ ...stepReward, count: FactRuleSchema, target: z.number().int().positive() })
);

/**
 * A quest. Before `availableFrom` (an ISO time) it isn't started: hidden, no progress and no
 * claim, while other quests may still name it in `after`.
 */
const QuestDefSchema = z.strictObject({
    id,
    reset: z.enum(["daily", "weekly", "none"]),
    requires,
    after: id.optional(),
    availableFrom: isoTime.optional(),
    steps: z.array(QuestStepSchema).min(1),
    retired,
    retiredAt,
});

export const QuestPackSchema = z
    .strictObject({
        reset: z
            .never({
                error: "reset moved to time.json; set dayStartsAtHourUtc and weekStartsOn there",
            })
            .optional(),
        quests: z.array(QuestDefSchema),
    })
    .default({ quests: [] });
