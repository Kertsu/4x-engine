import { z } from "zod";

import { defineErrors } from "./errors.js";

export const ContentErrors = defineErrors({ INVALID_CONTENT_PACK: "internal" });

const id = z.string().regex(/^[a-z0-9_-]+$/, "ids are lowercase slugs");
const amounts = z.record(id, z.number().nonnegative());
/** Items spent with `cost`, `{ itemId: count }`. */
const itemCost = z.record(id, z.number().int().positive()).default({});

export const ResourceDefSchema = z.object({
    id,
    starting: z.number().nonnegative().default(0),
    baseStorage: z.number().nonnegative(),
});

const requires = z
    .array(z.object({ buildingId: id, level: z.number().int().positive() }))
    .default([]);

/**
 * Capacities the engine understands, granted by the colony settings and by building levels and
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
    /** Build jobs that may run at once. */
    buildQueues: z.number().int().nonnegative().optional(),
    /** Training jobs that may run at once in each training building. */
    trainingQueues: z.number().int().nonnegative().optional(),
    /** Research jobs that may run at once. */
    researchQueues: z.number().int().nonnegative().optional(),
    /** While the sum is above 0, attacks on the colony find no target (usually from a perk). */
    shield: z.number().int().nonnegative().optional(),
});

/** Every queue holds one job unless a pack says otherwise; other sources add to these. */
const QUEUE_DEFAULTS = { buildQueues: 1, trainingQueues: 1, researchQueues: 1 };

/** A percentage bonus to one combat stat; same shape as resolveCombat's modifiers. */
export const CombatModifierSchema = z.strictObject({
    stat: z.enum(["hp", "atk", "def", "speed"]),
    percent: z.number(),
    class: id.optional(),
    when: z.enum(["always", "attacking", "defending"]).optional(),
});

/** A research level may require building levels and other research levels. */
const researchRequires = z
    .array(
        z.union([
            z.strictObject({ buildingId: id, level: z.number().int().positive() }),
            z.strictObject({ researchId: id, level: z.number().int().positive() }),
        ])
    )
    .default([]);

/** levels[i] describes research level i + 1: what it costs and what it gives once finished. */
export const ResearchLevelSchema = z.object({
    cost: amounts.default({}),
    itemCost,
    researchSeconds: z.number().int().nonnegative(),
    requires: researchRequires,
    /** Capacities this level grants while it is the research's current level. */
    grants: GrantsSchema.default({}),
    /** Combat modifiers for the colony's marches while this is the current level. */
    modifiers: z.array(CombatModifierSchema).default([]),
});

export const ResearchDefSchema = z.object({
    id,
    /** Opaque group id, for clients that show research in tabs or trees. The engine ignores it. */
    tab: id.optional(),
    levels: z.array(ResearchLevelSchema).min(1),
});

/** levels[i] describes level i + 1: what it costs to reach and what it yields once built. */
export const BuildingLevelSchema = z.object({
    cost: amounts.default({}),
    itemCost,
    buildSeconds: z.number().int().nonnegative(),
    productionPerHour: amounts.default({}),
    /** Inputs used while the building runs. If any input is empty the building stops entirely. */
    consumptionPerHour: amounts.default({}),
    /** Settled building levels the colony must have before this level can be started. */
    requires,
    storage: amounts.default({}),
    /** Amounts an attacking colony can't take while this is the building's current level. */
    protected: amounts.default({}),
    /** Most units one training job may hold when a unit trains here. Omitted means no limit. */
    trainCapacity: z.number().int().positive().optional(),
    /**
     * While this is the building's current level, `woundedPercent` % of the colony's combat losses
     * are wounded instead of killed, up to `capacity` wounded at once. Levels of every building add
     * up; the percent is capped at 100. No hospital means every loss is permanent.
     */
    hospital: z
        .object({
            capacity: z.number().int().nonnegative(),
            woundedPercent: z.number().min(0).max(100),
        })
        .optional(),
    /** Capacities this level grants while it is the building's current level. */
    grants: GrantsSchema.default({}),
});

/** Settings for every colony in the game. */
export const ColonySettingsSchema = z.object({
    /** Base capacities before any building. Queue counts default to 1 each. */
    grants: GrantsSchema.default({ marches: 1 }).transform((g) => ({ ...QUEUE_DEFAULTS, ...g })),
    /** Healing a wounded unit costs these percents of its trainCost and trainSeconds. */
    heal: z
        .object({
            costPercent: z.number().nonnegative().default(50),
            timePercent: z.number().nonnegative().default(50),
        })
        .default({ costPercent: 50, timePercent: 50 }),
    /** Most colonies one alliance may hold; no cap if unset. */
    allianceSize: z.number().int().positive().optional(),
});

export const BuildingDefSchema = z.object({
    id,
    startingLevel: z.number().int().nonnegative().default(0),
    levels: z.array(BuildingLevelSchema).min(1),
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
    /** Settled building levels the colony must have before training can start. */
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
            /** Resources one unit carries home when it plunders a colony. Not a combat stat. */
            load: z.number().nonnegative().default(0),
        })
        .optional(),
});

/**
 * What using an item does. The set is fixed: the engine only understands these, and an unknown
 * `type` fails validation.
 */
export const ItemEffectSchema = z.discriminatedUnion("type", [
    /** Adds resources, up to the storage caps. */
    z.strictObject({ type: z.literal("resources"), amounts }),
    /** Ends one running job in `queue` (or any queue) `seconds` sooner, but never before now. */
    z.strictObject({
        type: z.literal("speedup"),
        seconds: z.number().int().positive(),
        queue: z.enum(["build", "training", "heal", "research", "any"]),
    }),
    /**
     * Adds `grants` and attacker `modifiers` for `seconds`. Using a perk whose `group` (default:
     * the item id) is already active restarts it instead of stacking or extending.
     */
    z
        .strictObject({
            type: z.literal("perk"),
            seconds: z.number().int().positive(),
            group: id.optional(),
            grants: GrantsSchema.default({}),
            modifiers: z.array(CombatModifierSchema).default([]),
        })
        .refine(
            (p) => Object.keys(p.grants).length > 0 || p.modifiers.length > 0,
            "a perk needs grants or modifiers"
        ),
]);

export const ItemDefSchema = z.object({ id, effect: ItemEffectSchema });

/**
 * An account class: a colony picks one. Its `grants` add to the colony's like a building's, and
 * its `modifiers` apply to the colony's units in every fight, filtered by `when`.
 */
/**
 * Role effects beyond grants and modifiers. The set is fixed, like item effects: an unknown
 * `type` fails validation.
 */
export const RoleEffectSchema = z.discriminatedUnion("type", [
    /** Raises how much the colony's marches carry home from a colony they plunder. */
    z.strictObject({ type: z.literal("load"), percent: z.number().min(-100) }),
    /** Speeds up how fast the colony's marches gather at a node. */
    z.strictObject({ type: z.literal("gatherSpeed"), percent: z.number().min(-100) }),
]);

export const RoleDefSchema = z.object({
    id,
    grants: GrantsSchema.default({}),
    modifiers: z.array(CombatModifierSchema).default([]),
    effects: z.array(RoleEffectSchema).default([]),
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
});

/**
 * A hostile army colonies can march to and fight (PvE). Each game names and themes its own.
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
    /** A colony covers colonySize × colonySize tiles, on blocks aligned to multiples of it. */
    colonySize: z.number().int().positive().default(2),
    spawns: z.array(SpawnDefSchema).default([]),
    nodes: z.array(NodeDefSchema).default([]),
});

const DEFAULT_MAP = {
    width: 100,
    height: 100,
    secondsPerTile: 10,
    colonySize: 2,
    spawns: [],
    nodes: [],
};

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
        colony: ColonySettingsSchema.default({
            grants: { marches: 1, ...QUEUE_DEFAULTS },
            heal: { costPercent: 50, timePercent: 50 },
        }),
        map: MapDefSchema.default(DEFAULT_MAP),
    })
    .superRefine((pack, ctx) => {
        const resourceIds = new Set<string>();
        pack.resources.forEach((r, i) => {
            // A march report's reward lists resources by id and won items under `items`.
            if (r.id === "items") {
                ctx.addIssue({
                    code: "custom",
                    path: ["resources", i, "id"],
                    message: `"items" is reserved`,
                });
            }
            if (resourceIds.has(r.id)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["resources", i, "id"],
                    message: `duplicate resource "${r.id}"`,
                });
            }
            resourceIds.add(r.id);
        });
        const buildingIds = new Set<string>();
        pack.buildings.forEach((b, i) => {
            if (buildingIds.has(b.id)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["buildings", i, "id"],
                    message: `duplicate building "${b.id}"`,
                });
            }
            buildingIds.add(b.id);
            if (b.startingLevel > b.levels.length) {
                ctx.addIssue({
                    code: "custom",
                    path: ["buildings", i, "startingLevel"],
                    message: "startingLevel exceeds levels",
                });
            }
            b.levels.forEach((lvl, j) => {
                for (const field of [
                    "cost",
                    "productionPerHour",
                    "consumptionPerHour",
                    "storage",
                    "protected",
                ] as const) {
                    for (const rid of Object.keys(lvl[field])) {
                        if (!resourceIds.has(rid)) {
                            ctx.addIssue({
                                code: "custom",
                                path: ["buildings", i, "levels", j, field, rid],
                                message: `unknown resource "${rid}"`,
                            });
                        }
                    }
                }
            });
        });
        pack.buildings.forEach((b, i) => {
            b.levels.forEach((lvl, j) => {
                lvl.requires.forEach((req, k) => {
                    const path = ["buildings", i, "levels", j, "requires", k];
                    if (!buildingIds.has(req.buildingId)) {
                        ctx.addIssue({
                            code: "custom",
                            path,
                            message: `unknown building "${req.buildingId}"`,
                        });
                    } else if (req.buildingId === b.id && req.level >= j + 1) {
                        ctx.addIssue({
                            code: "custom",
                            path,
                            message:
                                "a level cannot require its own building at that level or higher",
                        });
                    }
                });
            });
        });
        const unitIds = new Set<string>();
        pack.units.forEach((u, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["units", i, ...path], message });
            if (unitIds.has(u.id)) {
                issue(["id"], `duplicate unit "${u.id}"`);
            }
            unitIds.add(u.id);
            for (const rid of Object.keys(u.trainCost)) {
                if (!resourceIds.has(rid)) {
                    issue(["trainCost", rid], `unknown resource "${rid}"`);
                }
            }
            if (!buildingIds.has(u.trainedIn)) {
                issue(["trainedIn"], `unknown building "${u.trainedIn}"`);
            }
            u.requires.forEach((req, k) => {
                if (!buildingIds.has(req.buildingId)) {
                    issue(["requires", k], `unknown building "${req.buildingId}"`);
                }
            });
        });
        const classIds = new Set(pack.units.flatMap((u) => (u.class ? [u.class] : [])));
        for (const [from, row] of Object.entries(pack.classDamage)) {
            for (const cls of [from, ...Object.keys(row)]) {
                if (!classIds.has(cls)) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["classDamage", from, ...(cls === from ? [] : [cls])],
                        message: `no unit has class "${cls}"`,
                    });
                }
            }
        }
        const researchIds = new Set(pack.research.map((r) => r.id));
        const seenResearch = new Set<string>();
        pack.research.forEach((r, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["research", i, ...path], message });
            if (seenResearch.has(r.id)) {
                issue(["id"], `duplicate research "${r.id}"`);
            }
            seenResearch.add(r.id);
            r.levels.forEach((lvl, j) => {
                for (const rid of Object.keys(lvl.cost)) {
                    if (!resourceIds.has(rid)) {
                        issue(["levels", j, "cost", rid], `unknown resource "${rid}"`);
                    }
                }
                lvl.requires.forEach((req, k) => {
                    const path = ["levels", j, "requires", k];
                    if ("buildingId" in req) {
                        if (!buildingIds.has(req.buildingId)) {
                            issue(path, `unknown building "${req.buildingId}"`);
                        }
                    } else if (!researchIds.has(req.researchId)) {
                        issue(path, `unknown research "${req.researchId}"`);
                    } else if (req.researchId === r.id && req.level >= j + 1) {
                        issue(
                            path,
                            "a level cannot require its own research at that level or higher"
                        );
                    }
                });
                lvl.modifiers.forEach((m, k) => {
                    if (m.class !== undefined && !classIds.has(m.class)) {
                        issue(
                            ["levels", j, "modifiers", k, "class"],
                            `no unit has class "${m.class}"`
                        );
                    }
                });
            });
        });
        const itemIds = new Set<string>();
        pack.items.forEach((item, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["items", i, ...path], message });
            if (itemIds.has(item.id)) {
                issue(["id"], `duplicate item "${item.id}"`);
            }
            itemIds.add(item.id);
            const e = item.effect;
            if (e.type === "resources") {
                for (const rid of Object.keys(e.amounts)) {
                    if (!resourceIds.has(rid)) {
                        issue(["effect", "amounts", rid], `unknown resource "${rid}"`);
                    }
                }
            }
            if (e.type === "perk") {
                e.modifiers.forEach((m, k) => {
                    if (m.class !== undefined && !classIds.has(m.class)) {
                        issue(
                            ["effect", "modifiers", k, "class"],
                            `no unit has class "${m.class}"`
                        );
                    }
                });
            }
        });
        const roleIds = new Set<string>();
        pack.roles.forEach((role, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["roles", i, ...path], message });
            if (roleIds.has(role.id)) {
                issue(["id"], `duplicate role "${role.id}"`);
            }
            roleIds.add(role.id);
            role.modifiers.forEach((m, k) => {
                if (m.class !== undefined && !classIds.has(m.class)) {
                    issue(["modifiers", k, "class"], `no unit has class "${m.class}"`);
                }
            });
        });
        const checkItemCost = (cost: Record<string, number>, path: (string | number)[]) => {
            for (const iid of Object.keys(cost)) {
                if (!itemIds.has(iid)) {
                    ctx.addIssue({
                        code: "custom",
                        path: [...path, "itemCost", iid],
                        message: `unknown item "${iid}"`,
                    });
                }
            }
        };
        pack.buildings.forEach((b, i) =>
            b.levels.forEach((l, j) => checkItemCost(l.itemCost, ["buildings", i, "levels", j]))
        );
        pack.research.forEach((r, i) =>
            r.levels.forEach((l, j) => checkItemCost(l.itemCost, ["research", i, "levels", j]))
        );
        pack.units.forEach((u, i) => checkItemCost(u.itemCost, ["units", i]));
        const encounterIds = new Set<string>();
        pack.encounters.forEach((enc, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["encounters", i, ...path], message });
            if (encounterIds.has(enc.id)) {
                issue(["id"], `duplicate encounter "${enc.id}"`);
            }
            encounterIds.add(enc.id);
            enc.levels.forEach((lvl, j) => {
                for (const uid of Object.keys(lvl.army)) {
                    const unit = pack.units.find((u) => u.id === uid);
                    if (!unit) {
                        issue(["levels", j, "army", uid], `unknown unit "${uid}"`);
                    } else if (!unit.stats) {
                        issue(["levels", j, "army", uid], `unit "${uid}" has no combat stats`);
                    }
                }
                for (const rid of Object.keys(lvl.reward)) {
                    if (!resourceIds.has(rid)) {
                        issue(["levels", j, "reward", rid], `unknown resource "${rid}"`);
                    }
                }
                for (const iid of Object.keys(lvl.items)) {
                    if (!itemIds.has(iid)) {
                        issue(["levels", j, "items", iid], `unknown item "${iid}"`);
                    }
                }
            });
        });
        if (pack.map.colonySize > Math.min(pack.map.width, pack.map.height)) {
            ctx.addIssue({
                code: "custom",
                path: ["map", "colonySize"],
                message: "a colony must fit on the map",
            });
        }
        const spawnIds = new Set<string>();
        const spawnTiles = new Set<string>();
        pack.map.spawns.forEach((sp, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["map", "spawns", i, ...path], message });
            if (spawnIds.has(sp.id)) {
                issue(["id"], `duplicate spawn "${sp.id}"`);
            }
            spawnIds.add(sp.id);
            const enc = pack.encounters.find((e) => e.id === sp.encounterId);
            if (!enc) {
                issue(["encounterId"], `unknown encounter "${sp.encounterId}"`);
            } else if (sp.level > enc.levels.length) {
                issue(["level"], `"${sp.encounterId}" has levels 1-${enc.levels.length}`);
            }
            if (sp.x >= pack.map.width || sp.y >= pack.map.height) {
                issue(["x"], "spawn is off the map");
            }
            const tile = `${sp.x},${sp.y}`;
            if (spawnTiles.has(tile)) {
                issue(["x"], `two spawns on tile ${tile}`);
            }
            spawnTiles.add(tile);
        });
        const nodeIds = new Set<string>();
        pack.map.nodes.forEach((n, i) => {
            const issue = (path: (string | number)[], message: string) =>
                ctx.addIssue({ code: "custom", path: ["map", "nodes", i, ...path], message });
            if (nodeIds.has(n.id)) {
                issue(["id"], `duplicate node "${n.id}"`);
            }
            nodeIds.add(n.id);
            if (!resourceIds.has(n.resource)) {
                issue(["resource"], `unknown resource "${n.resource}"`);
            }
            if (n.x >= pack.map.width || n.y >= pack.map.height) {
                issue(["x"], "node is off the map");
            }
            const tile = `${n.x},${n.y}`;
            if (spawnTiles.has(tile)) {
                issue(["x"], `two spawns or nodes on tile ${tile}`);
            }
            spawnTiles.add(tile);
        });
    });

export type ResourceDef = z.infer<typeof ResourceDefSchema>;
export type BuildingLevel = z.infer<typeof BuildingLevelSchema>;
export type BuildingDef = z.infer<typeof BuildingDefSchema>;
export type UnitDef = z.infer<typeof UnitDefSchema>;
export type ResearchLevel = z.infer<typeof ResearchLevelSchema>;
export type ResearchDef = z.infer<typeof ResearchDefSchema>;
/** One source of grants (colony settings, a building or research level, later perks or items). */
export type GrantSource = z.infer<typeof GrantsSchema>;
/** Summed grants. `marchSize` is null when no source sets it: no cap. */
export type Grants = {
    marches: number;
    marchSize: number | null;
    buildQueues: number;
    trainingQueues: number;
    researchQueues: number;
    shield: number;
};
export type ItemEffect = z.infer<typeof ItemEffectSchema>;
export type ItemDef = z.infer<typeof ItemDefSchema>;
export type RoleDef = z.infer<typeof RoleDefSchema>;
export type RoleEffect = z.infer<typeof RoleEffectSchema>;
export type EncounterLevel = z.infer<typeof EncounterLevelSchema>;
export type EncounterDef = z.infer<typeof EncounterDefSchema>;
export type SpawnDef = z.infer<typeof SpawnDefSchema>;
export type NodeDef = z.infer<typeof NodeDefSchema>;
export type MapDef = z.infer<typeof MapDefSchema>;
export type ContentPack = z.infer<typeof ContentPackSchema>;

/** Validates already-parsed pack files. Reading them from disk is the caller's job (core does no I/O). */
export function parseContentPack(files: {
    resources: unknown;
    buildings: unknown;
    /** Optional: a pack without units.json passes undefined. */
    units?: unknown;
    /** Optional: a pack without classDamage.json passes undefined. */
    classDamage?: unknown;
    /** Optional: a pack without encounters.json passes undefined. */
    encounters?: unknown;
    /** Optional: a pack without colony.json passes undefined. */
    colony?: unknown;
    /** Optional: a pack without research.json passes undefined. */
    research?: unknown;
    /** Optional: a pack without items.json passes undefined. */
    items?: unknown;
    /** Optional: a pack without roles.json passes undefined. */
    roles?: unknown;
    /** Optional: a pack without map.json gets a 100 × 100 map with no spawns. */
    map?: unknown;
}): ContentPack {
    const result = ContentPackSchema.safeParse(files);
    if (!result.success) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack:\n${z.prettifyError(result.error)}`
        );
    }
    return result.data;
}
