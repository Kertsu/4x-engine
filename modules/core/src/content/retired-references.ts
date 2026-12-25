import { targetOf } from "../base/requirements.js";
import type {
    ContentPack,
    FactRule,
    PurchaseRequirements,
    Requirement,
    Reward,
} from "./content-pack.js";
import { isRetired } from "./retired.js";

/**
 * A place where content that is still live grants, costs, produces, trains in or `requires` a
 * retired entry. `from` is the place, such as `buildings.farm.levels[2].cost`, and `retired` the
 * retired entry as `<kind>.<id>`, such as `resources.wood`.
 */
export type RetiredReference = { from: string; retired: string };

/** The kinds live content can name an entry of; the other retirable kinds are named by none. */
type ReferencedKind =
    | "resources"
    | "buildings"
    | "units"
    | "research"
    | "items"
    | "store"
    | "products"
    | "quests"
    | "commanders";

/**
 * The kinds of the ids a fact attribute holds, for the filters of a quest's count steps. `currency`
 * is a resource or an item.
 */
const ATTRIBUTE_KINDS: Readonly<Record<string, ReadonlyArray<ReferencedKind>>> = {
    resourceId: ["resources"],
    buildingId: ["buildings"],
    unitId: ["units"],
    researchId: ["research"],
    itemId: ["items"],
    offerId: ["store"],
    currency: ["resources", "items"],
    productId: ["products"],
    questId: ["quests"],
};

type Amounts = Readonly<Record<string, number>>;

/**
 * Every place where live content depends on retired content, in pack order. A retired entry may
 * name other retired entries, and only a drop table that a live item rolls on counts as live.
 *
 * Shared by the boot (`parseContentPack`) and the check of a pack before a deploy, so both refuse
 * the same packs. Besides grants and costs, a retired resource with `starting` and a retired
 * building with `startingLevel` count, since every new base would get them; so does an `anyOf`
 * whose options are all retired. An `anyOf` with a live option doesn't depend on the others. A
 * live quest's count step counts too when its `where` keeps only retired ids for an attribute that
 * names them: no base could finish it, and quests `after` it would stay locked for good. So does
 * the building whose level ends beginner protection: no new base could reach that level.
 */
export function findRetiredReferences(pack: ContentPack): Array<RetiredReference> {
    const retired: Record<ReferencedKind, ReadonlySet<string>> = {
        resources: retiredIds(pack.resources),
        buildings: retiredIds(pack.buildings),
        units: retiredIds(pack.units),
        research: retiredIds(pack.research),
        items: retiredIds(pack.items),
        store: retiredIds(pack.store),
        products: retiredIds(pack.products),
        quests: retiredIds(pack.quests.quests),
        commanders: retiredIds(pack.commanders),
    };
    const found: Array<RetiredReference> = [];

    const name = (from: string, kind: ReferencedKind, id: string) => {
        if (retired[kind].has(id)) {
            found.push({ from, retired: `${kind}.${id}` });
        }
    };
    const amounts = (from: string, kind: ReferencedKind, of: Amounts) => {
        for (const id of Object.keys(of)) {
            name(from, kind, id);
        }
    };
    const reward = (from: string, of: Pick<Reward, "resources" | "items"> | undefined) => {
        if (of) {
            amounts(`${from}.resources`, "resources", of.resources);
            amounts(`${from}.items`, "items", of.items);
        }
    };
    const requirements = (from: string, of: ReadonlyArray<Requirement>) => {
        of.forEach((requirement, index) => {
            const options = "anyOf" in requirement ? requirement.anyOf : [requirement];
            const targets = options.map(targetOf);
            const isOptionRetired = ({ kind, id }: (typeof targets)[number]) =>
                retired[kind === "building" ? "buildings" : "research"].has(id);
            if (!targets.every(isOptionRetired)) {
                return;
            }
            targets.forEach((target, option) => {
                const at = "anyOf" in requirement ? `[${index}].anyOf[${option}]` : `[${index}]`;
                name(
                    `${from}${at}`,
                    target.kind === "building" ? "buildings" : "research",
                    target.id
                );
            });
        });
    };
    const filters = (from: string, where: FactRule["where"]) => {
        for (const [attribute, filter] of Object.entries(where)) {
            const kinds = Object.hasOwn(ATTRIBUTE_KINDS, attribute)
                ? ATTRIBUTE_KINDS[attribute]
                : [];
            const values = (Array.isArray(filter) ? filter : [filter]).filter(
                (value) => typeof value === "string"
            );
            const isValueRetired = (value: string) =>
                kinds.some((kind) => retired[kind].has(value));
            if (values.length === 0 || !values.every(isValueRetired)) {
                continue;
            }
            for (const value of values) {
                for (const kind of kinds) {
                    name(`${from}.${attribute}`, kind, value);
                }
            }
        }
    };
    const purchase = (from: string, of: PurchaseRequirements | undefined) => {
        if (of) {
            requirements(`${from}.levels`, of.levels);
        }
    };

    for (const resource of pack.resources) {
        if (resource.starting > 0) {
            name(`resources.${resource.id}.starting`, "resources", resource.id);
        }
    }
    for (const building of pack.buildings) {
        const from = `buildings.${building.id}`;
        if (building.startingLevel > 0) {
            name(`${from}.startingLevel`, "buildings", building.id);
        }
        if (isRetired(building)) {
            continue;
        }
        building.levels.forEach((level, index) => {
            const at = `${from}.levels[${index}]`;
            amounts(`${at}.cost`, "resources", level.cost);
            amounts(`${at}.itemCost`, "items", level.itemCost);
            amounts(`${at}.productionPerHour`, "resources", level.productionPerHour);
            amounts(`${at}.consumptionPerHour`, "resources", level.consumptionPerHour);
            requirements(`${at}.requires`, level.requires);
        });
        building.slots?.forEach((slot, index) =>
            requirements(`${from}.slots[${index}].requires`, slot.requires)
        );
    }
    for (const unit of live(pack.units)) {
        const from = `units.${unit.id}`;
        amounts(`${from}.trainCost`, "resources", unit.trainCost);
        amounts(`${from}.itemCost`, "items", unit.itemCost);
        name(`${from}.trainedIn`, "buildings", unit.trainedIn);
        requirements(`${from}.requires`, unit.requires);
    }
    for (const research of live(pack.research)) {
        research.levels.forEach((level, index) => {
            const at = `research.${research.id}.levels[${index}]`;
            amounts(`${at}.cost`, "resources", level.cost);
            amounts(`${at}.itemCost`, "items", level.itemCost);
            requirements(`${at}.requires`, level.requires);
        });
    }
    const rolledTables = new Set<string>();
    for (const { id, effect } of live(pack.items)) {
        if (effect.type === "resources") {
            amounts(`items.${id}.effect.amounts`, "resources", effect.amounts);
        } else if (effect.type === "unlock" && effect.slot === "commander") {
            name(`items.${id}.effect.commander`, "commanders", effect.id);
        } else if (effect.type === "drop") {
            rolledTables.add(effect.drop);
        }
    }
    for (const table of pack.drops.filter(({ id }) => rolledTables.has(id))) {
        for (const entry of table.entries) {
            reward(`drops.${table.id}.entries.${entry.id}.reward`, entry.reward);
        }
    }
    for (const { id, synthesize, duplicateItems, stars = [] } of live(pack.commanders)) {
        amounts(`commanders.${id}.synthesize.itemCost`, "items", synthesize?.itemCost ?? {});
        amounts(`commanders.${id}.duplicateItems`, "items", duplicateItems ?? {});
        stars.forEach(({ cost, itemCost }, index) => {
            const at = `commanders.${id}.stars[${index}]`;
            amounts(`${at}.cost`, "resources", cost);
            amounts(`${at}.itemCost`, "items", itemCost ?? {});
        });
    }

    pack.vip?.levels.forEach((level, index) =>
        reward(`vip.levels[${index}].dailyReward`, level.dailyReward)
    );
    pack.signIn?.days.forEach((day, index) => reward(`signIn.days[${index}].reward`, day.reward));
    amounts("base.scoutCost", "resources", pack.base.scoutCost);
    const { untilBuilding } = pack.base.beginnerProtection ?? {};
    if (untilBuilding) {
        name("base.beginnerProtection.untilBuilding", "buildings", untilBuilding.buildingId);
    }
    for (const rank of pack.base.allianceRanks) {
        reward(`base.allianceRanks.${rank.id}.reward`, rank.reward);
    }
    for (const title of pack.base.allianceTitles) {
        reward(`base.allianceTitles.${title.id}.reward`, title.reward);
    }
    const tagCost = pack.base.allianceTag?.changeCost;
    if (tagCost) {
        reward("base.allianceTag.changeCost", tagCost);
    }
    reward("profile.renameCost", pack.profile.renameCost);
    for (const node of pack.map.nodes) {
        name(`map.nodes.${node.id}.resource`, "resources", node.resource);
    }
    for (const encounter of pack.encounters) {
        encounter.levels.forEach((level, index) => {
            const at = `encounters.${encounter.id}.levels[${index}]`;
            amounts(`${at}.reward`, "resources", level.reward);
            amounts(`${at}.items`, "items", level.items);
            reward(`${at}.rallyReward`, level.rallyReward);
        });
    }

    for (const template of live(pack.events)) {
        const from = `events.${template.id}`;
        requirements(`${from}.requires`, template.requires);
        for (const key of ["tiers", "allianceTiers"] as const) {
            template[key].forEach((tier, index) =>
                reward(`${from}.${key}[${index}].reward`, tier.reward)
            );
        }
        for (const scope of ["personal", "alliance"] as const) {
            template.rankRewards[scope].forEach((range, index) =>
                reward(`${from}.rankRewards.${scope}[${index}].reward`, range.reward)
            );
        }
    }
    for (const quest of live(pack.quests.quests)) {
        const from = `quests.${quest.id}`;
        requirements(`${from}.requires`, quest.requires);
        if (quest.after !== undefined) {
            name(`${from}.after`, "quests", quest.after);
        }
        quest.steps.forEach((step, index) => {
            const at = `${from}.steps[${index}]`;
            if ("reach" in step) {
                requirements(`${at}.reach`, step.reach);
            } else {
                filters(`${at}.count.where`, step.count.where);
            }
            reward(`${at}.reward`, step.reward);
        });
    }
    for (const offer of live(pack.store)) {
        const from = `store.${offer.id}`;
        name(`${from}.currency`, "resources", offer.currency);
        name(`${from}.currency`, "items", offer.currency);
        reward(`${from}.reward`, offer.reward);
        purchase(`${from}.requires`, offer.requires);
    }
    for (const product of live(pack.products)) {
        const from = `products.${product.id}`;
        reward(`${from}.reward`, product.reward);
        purchase(`${from}.requires`, product.requires);
    }
    for (const [kind, settings] of Object.entries(pack.chat ?? {})) {
        purchase(`chat.${kind}.requires`, settings?.requires);
    }

    return found;
}

/** The entries the pack hasn't retired. */
function live<Entry extends { retired?: boolean }>(entries: ReadonlyArray<Entry>): Array<Entry> {
    return entries.filter((entry) => !isRetired(entry));
}

function retiredIds(entries: ReadonlyArray<{ id: string; retired?: boolean }>): Set<string> {
    return new Set(entries.filter(isRetired).map(({ id }) => id));
}
