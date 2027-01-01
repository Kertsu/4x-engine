import type { z } from "zod";

import { countOf, describeRequirement, targetOf, unmetRequirements } from "../base/requirements.js";
import { slotCount } from "../building/building-slots.js";
import { chancePercent, MAX_DROP_ROLLS, totalWeight } from "../drop/drop.js";
import { attributesOf, ruleAttribute } from "../fact/fact.js";
import { MAX_RANDOM_LIMIT } from "../port/random-source.js";
import type {
    AllianceReward,
    BaseEffect,
    ChatPack,
    DropEntry,
    DropTable,
    EventTemplate,
    FactRule,
    GrantSource,
    LevelRequirement,
    MatchFormat,
    Product,
    PurchaseRequirements,
    QuestPack,
    Requirement,
    ResourceDef,
    SignInPack,
    StoreOffer,
    VipPack,
} from "./content-pack.js";
import type {
    BuildingDefSchema,
    BaseSettingsSchema,
    CombatModifierSchema,
    CommanderDefSchema,
    EncounterDefSchema,
    ItemDefSchema,
    MapDefSchema,
    ProfileSchema,
    ResearchDefSchema,
    ResourceDefSchema,
    RoleDefSchema,
    UnitDefSchema,
} from "./content-schemas.js";
import { reachableLevels } from "./reachable-levels.js";

/** A pack as the schemas parsed it, before its cross-references are checked. */
export type UncheckedPack = {
    resources: Array<z.infer<typeof ResourceDefSchema>>;
    buildings: Array<z.infer<typeof BuildingDefSchema>>;
    units: Array<z.infer<typeof UnitDefSchema>>;
    classDamage: Record<string, Record<string, number>>;
    encounters: Array<z.infer<typeof EncounterDefSchema>>;
    research: Array<z.infer<typeof ResearchDefSchema>>;
    items: Array<z.infer<typeof ItemDefSchema>>;
    roles: Array<z.infer<typeof RoleDefSchema>>;
    commanders: Array<z.infer<typeof CommanderDefSchema>>;
    vip?: VipPack;
    signIn?: SignInPack;
    chat?: ChatPack;
    map: z.infer<typeof MapDefSchema>;
    events: Array<EventTemplate>;
    quests: QuestPack;
    matches: Array<MatchFormat>;
    store: Array<StoreOffer>;
    products: Array<Product>;
    drops: Array<DropTable>;
    base: z.infer<typeof BaseSettingsSchema>;
    profile: z.infer<typeof ProfileSchema>;
};

type IssuePath = Array<string | number>;

type ReportIssue = (path: IssuePath, message: string) => void;

/** The ids each section declares, collected as the sections are checked in order. */
type KnownIds = {
    resources: ReadonlyMap<string, ResourceDef>;
    /** How many slots each building has. */
    buildings: ReadonlyMap<string, number>;
    units: Set<string>;
    classes: Set<string>;
    research: Set<string>;
    items: Set<string>;
};

/** Reserved: a march report's reward lists resources by id and won items under `items`. */
const RESERVED_RESOURCE_ID = "items";

/**
 * Checks what the schemas can't: unique ids, and that every id a pack refers to exists. Each
 * problem is reported to `ctx` with its path; sections are checked in pack order, so a pack's
 * problems are always listed the same way.
 */
export function validateContentPack(pack: UncheckedPack, ctx: z.RefinementCtx): void {
    const report: ReportIssue = (path, message) => ctx.addIssue({ code: "custom", path, message });

    const known: KnownIds = {
        resources: validateResources(pack, report),
        buildings: new Map(),
        units: new Set(),
        classes: new Set(pack.units.flatMap((unit) => (unit.class ? [unit.class] : []))),
        research: new Set(pack.research.map((research) => research.id)),
        items: new Set(),
    };

    known.buildings = validateBuildings(pack, known, report);
    validateBuildingRequirements(pack, known, report);
    known.units = validateUnits(pack, known, report);
    validateClassDamage(pack, known, report);
    validateResearch(pack, known, report);
    if (ctx.issues.length === 0) {
        // A pack the schemas or the checks above refused may lack what this reads, and its
        // unknown ids and impossible counts would only be reported again as unreachable.
        validateReachable(pack, report);
    }
    known.items = validateItems(pack, known, report);
    validateProfile(pack.profile, known, report);
    validateRoles(pack, known, report);
    validateCommanders(pack, known, report);
    if (pack.vip) {
        validateVip(pack.vip, known, report);
    }
    pack.signIn?.days.forEach((day, dayIndex) => {
        const path = ["signIn", "days", dayIndex];
        validateReward(day.reward, known, [...path, "reward"], report);
        if (day.vipPoints !== undefined && !pack.vip) {
            report([...path, "vipPoints"], "sign-in vipPoints require vip.json");
        }
    });
    validateBeginnerProtection(pack, report);
    validateGrantSpeeds(pack, report);
    requireKnownResources(pack.base.scoutCost, known, ["base", "scoutCost"], report, "forbidden");
    validateItemCosts(pack, known, report);
    validateEncounters(pack, known, report);
    validateMap(pack, known, report);
    validateAllianceRanks(pack, known, report);
    validateEvents(pack, known, report);
    validateQuests(pack.quests, known, report);
    validateMatchFormats(pack, report);
    validateStore(pack, known, report);
    validateProducts(pack, known, report);
    validateChat(pack, known, report);
    validateDropItems(pack, validateDrops(pack, known, report), report);
}

/**
 * Table ids are unique, and entry ids within their table; rewards name known ids; a guarantee names
 * entries of its table; the weights of a table add up to no more than a random source can roll; and
 * no chance that players see rounds to 0.
 */
function validateDrops(pack: UncheckedPack, known: KnownIds, report: ReportIssue): Set<string> {
    const tableIds = new Set<string>();

    pack.drops.forEach((table, tableIndex) => {
        const path = ["drops", tableIndex];
        trackId(tableIds, table.id, "drop table", path, report);

        const entryIds = new Set<string>();
        table.entries.forEach((entry, entryIndex) => {
            const entryPath = [...path, "entries", entryIndex];
            trackId(entryIds, entry.id, `entry of "${table.id}"`, entryPath, report);
            validateReward(entry.reward, known, [...entryPath, "reward"], report);
            requireSafeAmounts(entry.reward, [...entryPath, "reward"], report);
        });
        validateGuarantee(table, entryIds, path, report);

        // The schema has reported a weight that isn't a whole number from 1 already.
        if (!table.entries.every(({ weight }) => Number.isSafeInteger(weight) && weight >= 1)) {
            return;
        }
        const total = totalWeight(table);
        if (total > MAX_RANDOM_LIMIT) {
            report([...path, "entries"], `the weights add up to more than ${MAX_RANDOM_LIMIT}`);
            return;
        }
        if (table.showOdds) {
            table.entries.forEach((entry, entryIndex) => {
                if (chancePercent(entry.weight, total) === 0) {
                    report(
                        [...path, "entries", entryIndex, "weight"],
                        `a chance of ${entry.weight} in ${total} shows as 0%; raise its weight`
                    );
                }
            });
        }
    });

    return tableIds;
}

/** A guarantee names entries of its own table, each once. */
function validateGuarantee(
    table: DropTable,
    entryIds: Set<string>,
    path: IssuePath,
    report: ReportIssue
) {
    const named = new Set<string>();
    table.guarantee?.entries.forEach((entryId, index) => {
        const entryPath = [...path, "guarantee", "entries", index];
        if (!entryIds.has(entryId)) {
            report(entryPath, `"${table.id}" has no entry "${entryId}"`);
        }
        if (named.has(entryId)) {
            report(entryPath, `"${entryId}" is named twice`);
        }
        named.add(entryId);
    });
}

/** A drop item rolls on a table the pack has. */
function validateDropItems(pack: UncheckedPack, tableIds: Set<string>, report: ReportIssue) {
    pack.items.forEach(({ effect }, itemIndex) => {
        if (effect.type === "drop" && !tableIds.has(effect.drop)) {
            report(["items", itemIndex, "effect", "drop"], `unknown drop table "${effect.drop}"`);
        }
    });
}

/** The most of one id an entry may give, so that `MAX_DROP_ROLLS` rolls stay a safe integer. */
const MAX_DROP_AMOUNT = Math.floor(Number.MAX_SAFE_INTEGER / MAX_DROP_ROLLS);

function requireSafeAmounts(reward: DropEntry["reward"], path: IssuePath, report: ReportIssue) {
    for (const kind of ["resources", "items"] as const) {
        for (const [id, amount] of Object.entries(reward[kind])) {
            if (amount > MAX_DROP_AMOUNT) {
                report(
                    [...path, kind, id],
                    `at most ${MAX_DROP_AMOUNT}, so that ${MAX_DROP_ROLLS} rolls stay a whole number`
                );
            }
        }
    }
}

function validateProfile(profile: UncheckedPack["profile"], known: KnownIds, report: ReportIssue) {
    for (const [field, kind] of [
        ["avatars", "avatar"],
        ["frames", "frame"],
    ] as const) {
        const seen = new Set<string>();
        profile[field].forEach((cosmetic, index) =>
            trackId(seen, cosmetic.id, kind, ["profile", field, index], report)
        );
    }
    requireKnownResources(
        profile.renameCost.resources,
        known,
        ["profile", "renameCost", "resources"],
        report
    );
    requireKnownItems(profile.renameCost.items, known, ["profile", "renameCost", "items"], report);
    if (profile.levelBuildingId !== undefined && !known.buildings.has(profile.levelBuildingId)) {
        report(["profile", "levelBuildingId"], `unknown building "${profile.levelBuildingId}"`);
    }
}

/** `untilBuilding` names a building the pack has, and a level of it that no new base starts with. */
function validateBeginnerProtection(pack: UncheckedPack, report: ReportIssue) {
    const until = pack.base.beginnerProtection?.untilBuilding;
    if (!until) {
        return;
    }

    const path = ["base", "beginnerProtection", "untilBuilding"];
    const building = pack.buildings.find(({ id }) => id === until.buildingId);
    if (!building) {
        report([...path, "buildingId"], `unknown building "${until.buildingId}"`);
    } else if (until.level > building.levels.length) {
        report([...path, "level"], `"${building.id}" has ${building.levels.length} levels`);
    } else if (until.level <= building.startingLevel) {
        report([...path, "level"], `a new base already has "${building.id}" at this level`);
    }
}

function validateGrantSpeeds(pack: UncheckedPack, report: ReportIssue) {
    const sources: Array<GrantSource> = [
        pack.base.grants,
        ...pack.roles.map((role) => role.grants),
        ...(pack.vip?.levels ?? []).map((level) => level.grants),
        ...pack.buildings.flatMap(({ levels }) => levels.map((level) => level.grants)),
        ...pack.research.flatMap(({ levels }) => levels.map((level) => level.grants)),
        ...pack.items.flatMap(({ effect }) => (effect.type === "perk" ? [effect.grants] : [])),
    ];
    const grantSpeeds = [
        ["transfers", "transferSpeed"],
        ["scouts", "scoutSpeed"],
    ] as const;

    for (const [grant, speed] of grantSpeeds) {
        if (pack.base[speed] === undefined && sources.some((source) => (source[grant] ?? 0) > 0)) {
            report(["base", speed], `a positive speed is required when a source grants ${grant}`);
        }
    }
}

/**
 * Offer ids are unique; each currency is a resource or an item, rewards name known ids, a limit
 * that resets is set, and an availability that is set ends after it starts.
 */
function validateStore(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const offerIds = new Set<string>();

    pack.store.forEach((offer, offerIndex) => {
        const path = ["store", offerIndex];
        trackId(offerIds, offer.id, "store offer", path, report);

        const isResource = known.resources.has(offer.currency);
        const isItem = known.items.has(offer.currency);
        if (isResource === isItem) {
            const problem = isResource
                ? "is both a resource and an item"
                : "is no resource or item";
            report([...path, "currency"], `"${offer.currency}" ${problem}`);
        }
        if (offer.limitResets && offer.limit === undefined) {
            report([...path, "limitResets"], "limitResets needs a limit");
        }
        if (
            offer.availableFrom &&
            offer.availableUntil &&
            offer.availableUntil <= offer.availableFrom
        ) {
            report([...path, "availableUntil"], "an offer must end after it starts");
        }
        validateReward(offer.reward, known, [...path, "reward"], report);
        validatePurchaseRequirements(
            offer.requires,
            pack.vip,
            known,
            [...path, "requires"],
            report
        );
    });
}

/** Product ids are unique, a limit that resets is set, and rewards and prerequisites are known. */
function validateProducts(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const productIds = new Set<string>();

    pack.products.forEach((product, productIndex) => {
        const path = ["products", productIndex];
        trackId(productIds, product.id, "product", path, report);
        if (product.limitResets && product.limit === undefined) {
            report([...path, "limitResets"], "limitResets needs a limit");
        }
        validateReward(product.reward, known, [...path, "reward"], report);
        validatePurchaseRequirements(
            product.requires,
            pack.vip,
            known,
            [...path, "requires"],
            report
        );
    });
}

/** What a base needs to post in each kind of chat names known ids and configured VIP levels. */
function validateChat({ chat, vip }: UncheckedPack, known: KnownIds, report: ReportIssue) {
    for (const [kind, settings] of Object.entries(chat ?? {})) {
        validatePurchaseRequirements(
            settings?.requires,
            vip,
            known,
            ["chat", kind, "requires"],
            report
        );
    }
}

/** Match format ids are unique. */
function validateMatchFormats(pack: UncheckedPack, report: ReportIssue) {
    const formatIds = new Set<string>();

    pack.matches.forEach((format, formatIndex) => {
        trackId(formatIds, format.id, "match format", ["matches", formatIndex], report);
    });
}

/**
 * Template ids are unique; rules name a known fact kind and filter or count only by its
 * attributes, with values of the attribute's type; requires and rewards name known ids; tier
 * points rise.
 */
function validateEvents(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const templateIds = new Set<string>();

    pack.events.forEach((template, templateIndex) => {
        const path = ["events", templateIndex];
        trackId(templateIds, template.id, "event", path, report);

        validateRequirements(template.requires, known, [...path, "requires"], report);

        template.rules.forEach((rule, ruleIndex) =>
            validateFactRule(rule, known, [...path, "rules", ruleIndex], report)
        );

        for (const key of ["tiers", "allianceTiers"] as const) {
            template[key].forEach((tier, tierIndex) => {
                const tierPath = [...path, key, tierIndex];
                if (tierIndex > 0 && tier.points <= template[key][tierIndex - 1].points) {
                    report([...tierPath, "points"], "tier points must rise");
                }
                validateReward(tier.reward, known, [...tierPath, "reward"], report);
            });
        }

        for (const scope of ["personal", "alliance"] as const) {
            template.rankRewards[scope].forEach((range, rangeIndex) => {
                const rangePath = [...path, "rankRewards", scope, rangeIndex];
                const previous = template.rankRewards[scope][rangeIndex - 1];
                if (range.to < range.from) {
                    report([...rangePath, "to"], "a rank range must not end before it starts");
                }
                if (previous && range.from <= previous.to) {
                    report([...rangePath, "from"], "rank ranges must rise without overlapping");
                }
                validateReward(range.reward, known, [...rangePath, "reward"], report);
            });
        }
    });
}

function validateFactRule(rule: FactRule, known: KnownIds, path: IssuePath, report: ReportIssue) {
    const attributes = attributesOf(rule.on);
    if (!attributes) {
        report([...path, "on"], `unknown fact kind "${rule.on}"`);
        return;
    }

    const typeOf = (key: string) => {
        const attribute = ruleAttribute(attributes, key);
        if (attribute?.resourceId !== undefined && !known.resources.has(attribute.resourceId)) {
            return undefined;
        }
        return attribute?.type;
    };

    for (const [key, filter] of Object.entries(rule.where)) {
        const type = typeOf(key);
        if (!type) {
            report([...path, "where", key], `"${key}" is not an attribute of ${rule.on}`);
            continue;
        }

        const values = Array.isArray(filter) ? filter : [filter];
        const fits = values.every((value) =>
            typeof value === "object" ? type === "number" : typeof value === type
        );
        if (!fits) {
            report([...path, "where", key], `${key} is a ${type}`);
        }
    }

    if (typeof rule.points === "object" && typeOf(rule.points.per) !== "number") {
        report([...path, "points", "per"], "per must name a number attribute");
    }
}

/**
 * Every id in `requirements` exists, also inside `anyOf`, and no `count` asks for more instances
 * than the building has slots.
 */
function validateRequirements(
    requirements: Array<Requirement>,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    requirements.forEach((requirement, index) => {
        const entryPath = [...path, index];

        if ("anyOf" in requirement) {
            requirement.anyOf.forEach((option, optionIndex) =>
                requireKnownLevel(option, known, [...entryPath, "anyOf", optionIndex], report)
            );
        } else {
            requireKnownLevel(requirement, known, entryPath, report);
        }
    });
}

function requireKnownLevel(
    requirement: LevelRequirement,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    const { kind, id } = targetOf(requirement);
    if (kind === "research") {
        if (!known.research.has(id)) {
            report(path, `unknown research "${id}"`);
        }
        return;
    }

    const slots = known.buildings.get(id);
    const count = countOf(requirement);
    if (slots === undefined) {
        report(path, `unknown building "${id}"`);
    } else if (count > slots) {
        report([...path, "count"], `building "${id}" has ${slots} slot${slots === 1 ? "" : "s"}`);
    }
}

function validatePurchaseRequirements(
    requires: PurchaseRequirements | undefined,
    vip: VipPack | undefined,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    if (!requires) {
        return;
    }
    validateRequirements(requires.levels, known, [...path, "levels"], report);
    if (requires.vipLevel !== undefined && requires.vipLevel >= (vip?.levels.length ?? 0)) {
        report([...path, "vipLevel"], "expected a configured VIP level");
    }
}

function validateQuests({ quests }: QuestPack, known: KnownIds, report: ReportIssue) {
    const seenIds = new Set<string>();
    const indexById = new Map(quests.map((quest, index) => [quest.id, index]));

    quests.forEach((quest, index) => {
        const path = ["quests", "quests", index];
        trackId(seenIds, quest.id, "quest", path, report);
        if (quest.after !== undefined) {
            const predecessorIndex = indexById.get(quest.after);
            if (predecessorIndex === undefined) {
                report([...path, "after"], `unknown quest "${quest.after}"`);
            } else if (quests[predecessorIndex].reset !== "none") {
                report([...path, "after"], `quest "${quest.after}" must have reset: "none"`);
            }
        }
        validateRequirements(quest.requires, known, [...path, "requires"], report);
        quest.steps.forEach((step, stepIndex) => {
            const stepPath = [...path, "steps", stepIndex];
            if ("count" in step) {
                validateFactRule(step.count, known, [...stepPath, "count"], report);
            } else {
                validateRequirements(step.reach, known, [...stepPath, "reach"], report);
            }
            validateReward(step.reward, known, [...stepPath, "reward"], report);
        });
    });

    const checked = new Set<number>();
    for (const start of indexById.values()) {
        const chain = new Set<number>();
        let index: number | undefined = start;
        while (index !== undefined && !checked.has(index)) {
            if (chain.has(index)) {
                report(["quests", "quests", index, "after"], "quest chain contains a cycle");
                break;
            }
            chain.add(index);
            const after: string | undefined = quests[index].after;
            index = after === undefined ? undefined : indexById.get(after);
        }
        for (const visited of chain) {
            checked.add(visited);
        }
    }
}

/**
 * Rank and title ids are unique, a rank lists each permission once, minRank is a rank, and an
 * alliance tag change costs known resources and items.
 */
function validateAllianceRanks(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const rankIds = new Set<string>();
    const titleIds = new Set<string>();

    pack.base.allianceRanks.forEach((rank, index) => {
        const path = ["base", "allianceRanks", index];
        trackId(rankIds, rank.id, "alliance rank", path, report);
        if (new Set(rank.permissions).size !== rank.permissions.length) {
            report([...path, "permissions"], "a permission is listed twice");
        }
        validateReward(rank.reward, known, [...path, "reward"], report);
    });
    pack.base.allianceTitles.forEach((title, index) => {
        const path = ["base", "allianceTitles", index];
        trackId(titleIds, title.id, "alliance title", path, report);
        if (title.minRank !== undefined && !rankIds.has(title.minRank)) {
            report([...path, "minRank"], `unknown alliance rank "${title.minRank}"`);
        }
        validateReward(title.reward, known, [...path, "reward"], report);
    });

    const cost = pack.base.allianceTag?.changeCost;
    if (cost) {
        const path = ["base", "allianceTag", "changeCost"];
        requireKnownResources(cost.resources, known, [...path, "resources"], report);
        requireKnownItems(cost.items, known, [...path, "items"], report);
    }

    if (
        pack.base.allianceRewardExpirySeconds === undefined &&
        [...pack.base.allianceRanks, ...pack.base.allianceTitles].some((seat) => seat.reward)
    ) {
        report(["base", "allianceRewardExpirySeconds"], "required for alliance rewards");
    }
}

function validateReward(
    reward: Pick<AllianceReward, "resources" | "items"> | undefined,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    if (reward) {
        requireKnownResources(reward.resources, known, [...path, "resources"], report);
        requireKnownItems(reward.items, known, [...path, "items"], report);
    }
}

/** Reports `id` if `seenIds` already holds it, then adds it. */
function trackId(
    seenIds: Set<string>,
    id: string,
    kind: string,
    path: IssuePath,
    report: ReportIssue
) {
    if (seenIds.has(id)) {
        report([...path, "id"], `duplicate ${kind} "${id}"`);
    }
    seenIds.add(id);
}

function requireKnownResources(
    amounts: Record<string, number>,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue,
    premium: "allowed" | "forbidden" = "allowed"
) {
    for (const resourceId of Object.keys(amounts)) {
        const resource = known.resources.get(resourceId);
        if (!resource) {
            report([...path, resourceId], `unknown resource "${resourceId}"`);
        } else if (resource.premium && premium === "forbidden") {
            report([...path, resourceId], `premium resource "${resourceId}" is not allowed here`);
        }
    }
}

/** Effects of any source: one limited to a resource names a known one. */
function validateEffects(
    effects: ReadonlyArray<BaseEffect>,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    effects.forEach((effect, index) => {
        if ("resource" in effect && effect.resource !== undefined) {
            if (!known.resources.has(effect.resource)) {
                report([...path, index, "resource"], `unknown resource "${effect.resource}"`);
            }
        }
    });
}

function requireKnownClasses(
    modifiers: Array<z.infer<typeof CombatModifierSchema>>,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    modifiers.forEach((modifier, index) => {
        if (modifier.class !== undefined && !known.classes.has(modifier.class)) {
            report([...path, index, "class"], `no unit has class "${modifier.class}"`);
        }
    });
}

function validateResources(
    pack: UncheckedPack,
    report: ReportIssue
): ReadonlyMap<string, ResourceDef> {
    const resources = new Map<string, ResourceDef>();

    pack.resources.forEach((resource, index) => {
        const path = ["resources", index, "id"];

        if (resource.id === RESERVED_RESOURCE_ID) {
            report(path, `"${RESERVED_RESOURCE_ID}" is reserved`);
        }
        if (resources.has(resource.id)) {
            report(path, `duplicate resource "${resource.id}"`);
        }
        resources.set(resource.id, resource);
    });

    return resources;
}

/** Resource fields of a building level and whether they allow premium ids. */
const BUILDING_RESOURCE_FIELDS = [
    ["cost", "allowed"],
    ["productionPerHour", "forbidden"],
    ["consumptionPerHour", "allowed"],
    ["storage", "forbidden"],
    ["protected", "allowed"],
] as const;

/** Checks every building, and returns how many slots each has by id. */
function validateBuildings(
    pack: UncheckedPack,
    known: KnownIds,
    report: ReportIssue
): Map<string, number> {
    const buildingIds = new Set<string>();

    pack.buildings.forEach((building, buildingIndex) => {
        trackId(buildingIds, building.id, "building", ["buildings", buildingIndex], report);

        if (building.startingLevel > building.levels.length) {
            report(["buildings", buildingIndex, "startingLevel"], "startingLevel exceeds levels");
        }

        building.levels.forEach((level, levelIndex) => {
            for (const [field, premium] of BUILDING_RESOURCE_FIELDS) {
                const path = ["buildings", buildingIndex, "levels", levelIndex, field];
                requireKnownResources(level[field], known, path, report, premium);
            }
            const modifiersPath = ["buildings", buildingIndex, "levels", levelIndex, "modifiers"];
            requireKnownClasses(level.modifiers, known, modifiersPath, report);
            const effectsPath = ["buildings", buildingIndex, "levels", levelIndex, "effects"];
            validateEffects(level.effects, known, effectsPath, report);
        });
    });

    return new Map(pack.buildings.map((building) => [building.id, slotCount(building)]));
}

function validateBuildingRequirements(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    pack.buildings.forEach((building, buildingIndex) => {
        building.levels.forEach((level, levelIndex) => {
            validateRequirements(
                level.requires,
                known,
                ["buildings", buildingIndex, "levels", levelIndex, "requires"],
                report
            );
        });
        building.slots?.forEach((slot, slotIndex) => {
            validateRequirements(
                slot.requires,
                known,
                ["buildings", buildingIndex, "slots", slotIndex, "requires"],
                report
            );
        });
    });
}

/**
 * Every slot of every building can be built and raised to the building's last level, and every
 * research reaches its last level, from a base founded now (`reachableLevels`). For each slot that
 * stops short, and each research, each entry of the `requires` of its next upgrade that is still
 * unmet then is reported once: they are what it waits for, on its own building, on another, or
 * round a circle. A slot that slot 0's `startingLevel` puts ahead of the others is no proof that
 * they can follow.
 */
function validateReachable(pack: UncheckedPack, report: ReportIssue) {
    const reached = reachableLevels(pack);
    const reported = new Set<string>();
    const reportUnmet = (requires: Array<Requirement>, path: IssuePath, what: string) => {
        unmetRequirements(reached, requires).forEach((requirement) => {
            const entryPath = [...path, requires.indexOf(requirement)];
            const key = entryPath.join(".");
            if (!reported.has(key)) {
                reported.add(key);
                report(
                    entryPath,
                    `${what} can never be built: no base reaches ${describeRequirement(requirement)}`
                );
            }
        });
    };

    pack.buildings.forEach((building, buildingIndex) => {
        const path = ["buildings", buildingIndex];

        reached.buildings[building.id].forEach((level, slot) => {
            if (level === building.levels.length) {
                return;
            }
            if (level === 0 && building.slots) {
                reportUnmet(
                    building.slots[slot].requires,
                    [...path, "slots", slot, "requires"],
                    "slot"
                );
            }
            const levelPath = [...path, "levels", level, "requires"];
            reportUnmet(building.levels[level].requires, levelPath, "level");
        });
    });
    pack.research.forEach((research, researchIndex) => {
        const highest = reached.research[research.id];
        if (highest < research.levels.length) {
            const path = ["research", researchIndex, "levels", highest, "requires"];
            reportUnmet(research.levels[highest].requires, path, "level");
        }
    });
}

function validateUnits(pack: UncheckedPack, known: KnownIds, report: ReportIssue): Set<string> {
    const unitIds = new Set<string>();

    pack.units.forEach((unit, unitIndex) => {
        const reportUnit: ReportIssue = (path, message) =>
            report(["units", unitIndex, ...path], message);

        trackId(unitIds, unit.id, "unit", ["units", unitIndex], report);

        requireKnownResources(unit.trainCost, known, ["units", unitIndex, "trainCost"], report);

        if (!known.buildings.has(unit.trainedIn)) {
            reportUnit(["trainedIn"], `unknown building "${unit.trainedIn}"`);
        }

        validateRequirements(unit.requires, known, ["units", unitIndex, "requires"], report);
    });

    return unitIds;
}

function validateClassDamage(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    for (const [attackerClass, multipliers] of Object.entries(pack.classDamage)) {
        for (const unitClass of [attackerClass, ...Object.keys(multipliers)]) {
            if (!known.classes.has(unitClass)) {
                const path = [
                    "classDamage",
                    attackerClass,
                    ...(unitClass === attackerClass ? [] : [unitClass]),
                ];
                report(path, `no unit has class "${unitClass}"`);
            }
        }
    }
}

function validateResearch(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const seenResearchIds = new Set<string>();

    pack.research.forEach((research, researchIndex) => {
        trackId(seenResearchIds, research.id, "research", ["research", researchIndex], report);

        research.levels.forEach((level, levelIndex) => {
            requireKnownResources(
                level.cost,
                known,
                ["research", researchIndex, "levels", levelIndex, "cost"],
                report
            );

            validateRequirements(
                level.requires,
                known,
                ["research", researchIndex, "levels", levelIndex, "requires"],
                report
            );

            const modifiersPath = ["research", researchIndex, "levels", levelIndex, "modifiers"];
            requireKnownClasses(level.modifiers, known, modifiersPath, report);
            const effectsPath = ["research", researchIndex, "levels", levelIndex, "effects"];
            validateEffects(level.effects, known, effectsPath, report);
        });
    });
}

function validateItems(pack: UncheckedPack, known: KnownIds, report: ReportIssue): Set<string> {
    const itemIds = new Set<string>();

    pack.items.forEach((item, itemIndex) => {
        trackId(itemIds, item.id, "item", ["items", itemIndex], report);

        const effect = item.effect;

        if (effect.type === "vipPoints" && !pack.vip) {
            report(["items", itemIndex, "effect", "type"], "vipPoints items require vip.json");
        }
        if (
            effect.type === "commanderXp" &&
            !pack.commanders.some(({ levels }) => levels.length > 1)
        ) {
            report(
                ["items", itemIndex, "effect", "type"],
                "commanderXp items require a commander with more than one level"
            );
        }
        if (effect.type === "unlock") {
            const { slot, id } = effect;
            const catalogs = {
                avatar: pack.profile.avatars,
                frame: pack.profile.frames,
                commander: pack.commanders,
            };
            if (!catalogs[slot].some((entry) => entry.id === id)) {
                report(["items", itemIndex, "effect", slot], `unknown ${slot} "${id}"`);
            }
        }

        if (effect.type === "resources") {
            requireKnownResources(
                effect.amounts,
                known,
                ["items", itemIndex, "effect", "amounts"],
                report
            );
        }
        if (effect.type === "perk") {
            requireKnownClasses(
                effect.modifiers,
                known,
                ["items", itemIndex, "effect", "modifiers"],
                report
            );
        }
    });

    return itemIds;
}

function validateRoles(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const roleIds = new Set<string>();

    pack.roles.forEach((role, roleIndex) => {
        trackId(roleIds, role.id, "role", ["roles", roleIndex], report);
        requireKnownClasses(role.modifiers, known, ["roles", roleIndex, "modifiers"], report);
        validateEffects(role.effects, known, ["roles", roleIndex, "effects"], report);
    });
}

/**
 * Commander ids are unique, and what one costs and what a second one gives name known items. A
 * second one doesn't give an item that unlocks the same commander, or its owner could use that one
 * without end.
 */
function validateCommanders(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const commanderIds = new Set<string>();

    pack.commanders.forEach((commander, index) => {
        const { id, synthesize, duplicateItems } = commander;
        const path = ["commanders", index];
        trackId(commanderIds, id, "commander", path, report);
        requireKnownItems(
            synthesize?.itemCost ?? {},
            known,
            [...path, "synthesize", "itemCost"],
            report
        );
        requireKnownItems(duplicateItems ?? {}, known, [...path, "duplicateItems"], report);
        for (const { id: itemId, effect } of pack.items) {
            const unlocksIt =
                effect.type === "unlock" && effect.slot === "commander" && effect.id === id;
            if (unlocksIt && Object.hasOwn(duplicateItems ?? {}, itemId)) {
                report(
                    [...path, "duplicateItems", itemId],
                    `item "${itemId}" unlocks this commander itself`
                );
            }
        }
        validateCommanderLevels(commander, path, report);
        validateCommanderStars(commander, known, path, report);
    });
}

function validateCommanderLevels(
    { levels }: UncheckedPack["commanders"][number],
    path: IssuePath,
    report: ReportIssue
) {
    levels.forEach(({ xp }, index) => {
        if (index === 0 && xp !== 0) {
            report([...path, "levels", index, "xp"], "commander level 1 must start at 0 xp");
        } else if (index > 0 && xp <= levels[index - 1].xp) {
            report([...path, "levels", index, "xp"], "commander xp must increase strictly");
        }
    });
}

/**
 * Every commander has the first star, so that one costs nothing, and the others cost known items
 * and resources. Each raises the cap of the level, up to the last level at most.
 */
function validateCommanderStars(
    { levels, stars = [] }: UncheckedPack["commanders"][number],
    known: KnownIds,
    commanderPath: IssuePath,
    report: ReportIssue
) {
    stars.forEach(({ itemCost, cost, maxLevel }, index) => {
        const path = [...commanderPath, "stars", index];
        if (index === 0 && (itemCost || Object.keys(cost).length > 0)) {
            report(path, "every commander has the first star, so it can't cost anything");
        }
        if (index > 0 && !itemCost) {
            report([...path, "itemCost"], "every star after the first needs an itemCost");
        }
        requireKnownItems(itemCost ?? {}, known, [...path, "itemCost"], report);
        requireKnownResources(cost, known, [...path, "cost"], report);

        if (index > 0 && maxLevel <= stars[index - 1].maxLevel) {
            report([...path, "maxLevel"], "the maxLevel of a commander's stars must rise");
        }
        if (maxLevel > levels.length) {
            report([...path, "maxLevel"], `the commander's last level is ${levels.length}`);
        }
    });
}

function validateVip(vip: VipPack, known: KnownIds, report: ReportIssue) {
    vip.levels.forEach((level, index) => {
        const path = ["vip", "levels", index];
        const previous = vip.levels[index - 1];
        if (!previous && level.points !== 0) {
            report([...path, "points"], "VIP level 0 must start at 0 points");
        } else if (previous && level.points <= previous.points) {
            report([...path, "points"], "VIP point thresholds must increase strictly");
        }
        requireKnownClasses(level.modifiers, known, [...path, "modifiers"], report);
        validateEffects(level.effects, known, [...path, "effects"], report);
        validateReward(level.dailyReward, known, [...path, "dailyReward"], report);
    });

    for (const resourceId of Object.keys(vip.pointsPerPremiumSpent)) {
        if (!known.resources.get(resourceId)?.premium) {
            report(["vip", "pointsPerPremiumSpent", resourceId], "expected a premium resource id");
        }
    }
}

function validateItemCosts(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const checkCost = (cost: Record<string, number>, path: IssuePath) =>
        requireKnownItems(cost, known, [...path, "itemCost"], report);

    pack.buildings.forEach((building, buildingIndex) =>
        building.levels.forEach((level, levelIndex) =>
            checkCost(level.itemCost, ["buildings", buildingIndex, "levels", levelIndex])
        )
    );
    pack.research.forEach((research, researchIndex) =>
        research.levels.forEach((level, levelIndex) =>
            checkCost(level.itemCost, ["research", researchIndex, "levels", levelIndex])
        )
    );
    pack.units.forEach((unit, unitIndex) => checkCost(unit.itemCost, ["units", unitIndex]));
}

function requireKnownItems(
    amounts: Record<string, number>,
    known: KnownIds,
    path: IssuePath,
    report: ReportIssue
) {
    for (const itemId of Object.keys(amounts)) {
        if (!known.items.has(itemId)) {
            report([...path, itemId], `unknown item "${itemId}"`);
        }
    }
}

function validateEncounters(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const encounterIds = new Set<string>();

    pack.encounters.forEach((encounter, encounterIndex) => {
        const reportEncounter: ReportIssue = (path, message) =>
            report(["encounters", encounterIndex, ...path], message);

        trackId(encounterIds, encounter.id, "encounter", ["encounters", encounterIndex], report);

        encounter.levels.forEach((level, levelIndex) => {
            for (const unitId of Object.keys(level.army)) {
                const unit = pack.units.find((candidate) => candidate.id === unitId);

                if (!unit) {
                    reportEncounter(
                        ["levels", levelIndex, "army", unitId],
                        `unknown unit "${unitId}"`
                    );
                } else if (!unit.stats) {
                    reportEncounter(
                        ["levels", levelIndex, "army", unitId],
                        `unit "${unitId}" has no combat stats`
                    );
                }
            }

            requireKnownResources(
                level.reward,
                known,
                ["encounters", encounterIndex, "levels", levelIndex, "reward"],
                report
            );

            for (const itemId of Object.keys(level.items)) {
                if (!known.items.has(itemId)) {
                    reportEncounter(
                        ["levels", levelIndex, "items", itemId],
                        `unknown item "${itemId}"`
                    );
                }
            }
            validateReward(
                level.rallyReward,
                known,
                ["levels", levelIndex, "rallyReward"],
                reportEncounter
            );
        });
    });
}

function validateMap(pack: UncheckedPack, known: KnownIds, report: ReportIssue) {
    const { map } = pack;

    if (map.baseSize > Math.min(map.width, map.height)) {
        report(["map", "baseSize"], "a base must fit on the map");
    }

    const isOffMap = (tile: { x: number; y: number }) =>
        tile.x >= map.width || tile.y >= map.height;
    const takenTiles = new Set<string>();

    const spawnIds = new Set<string>();
    map.spawns.forEach((spawn, spawnIndex) => {
        const reportSpawn: ReportIssue = (path, message) =>
            report(["map", "spawns", spawnIndex, ...path], message);

        trackId(spawnIds, spawn.id, "spawn", ["map", "spawns", spawnIndex], report);

        const encounter = pack.encounters.find((candidate) => candidate.id === spawn.encounterId);
        if (!encounter) {
            reportSpawn(["encounterId"], `unknown encounter "${spawn.encounterId}"`);
        } else if (spawn.level > encounter.levels.length) {
            reportSpawn(
                ["level"],
                `"${spawn.encounterId}" has levels 1-${encounter.levels.length}`
            );
        }

        if (isOffMap(spawn)) {
            reportSpawn(["x"], "spawn is off the map");
        }

        const tile = `${spawn.x},${spawn.y}`;
        if (takenTiles.has(tile)) {
            reportSpawn(["x"], `two spawns on tile ${tile}`);
        }
        takenTiles.add(tile);
    });

    const nodeIds = new Set<string>();
    map.nodes.forEach((node, nodeIndex) => {
        const reportNode: ReportIssue = (path, message) =>
            report(["map", "nodes", nodeIndex, ...path], message);

        trackId(nodeIds, node.id, "node", ["map", "nodes", nodeIndex], report);

        if (!known.resources.has(node.resource)) {
            reportNode(["resource"], `unknown resource "${node.resource}"`);
        }

        if (isOffMap(node)) {
            reportNode(["x"], "node is off the map");
        }

        const tile = `${node.x},${node.y}`;
        if (takenTiles.has(tile)) {
            reportNode(["x"], `two spawns or nodes on tile ${tile}`);
        }
        takenTiles.add(tile);
    });
}
