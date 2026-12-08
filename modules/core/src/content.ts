import { z } from "zod";

import { defineErrors } from "./errors.js";

export const ContentErrors = defineErrors({ INVALID_CONTENT_PACK: "internal" });

const id = z.string().regex(/^[a-z0-9_-]+$/, "ids are lowercase slugs");
const amounts = z.record(id, z.number().nonnegative());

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
});

/** levels[i] describes level i + 1: what it costs to reach and what it yields once built. */
export const BuildingLevelSchema = z.object({
    cost: amounts.default({}),
    buildSeconds: z.number().int().nonnegative(),
    productionPerHour: amounts.default({}),
    /** Inputs used while the building runs. If any input is empty the building stops entirely. */
    consumptionPerHour: amounts.default({}),
    /** Settled building levels the colony must have before this level can be started. */
    requires,
    storage: amounts.default({}),
    /** Most units one training job may hold when a unit trains here. Omitted means no limit. */
    trainCapacity: z.number().int().positive().optional(),
    /** Capacities this level grants while it is the building's current level. */
    grants: GrantsSchema.default({}),
});

/** Settings for every colony in the game. */
export const ColonySettingsSchema = z.object({
    /** Base capacities before any building. */
    grants: GrantsSchema.default({ marches: 1 }),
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
        })
        .optional(),
});

/** levels[i] describes level i + 1 of an encounter. */
export const EncounterLevelSchema = z.object({
    /** Defending army, `{ unitId: count }`. Every unit must exist and have combat stats. */
    army: z
        .record(id, z.number().int().positive())
        .refine((a) => Object.keys(a).length > 0, "an encounter level needs at least one unit"),
    /** Resources the attacker brings home after a win. */
    reward: amounts.default({}),
});

/**
 * A hostile army colonies can march to and fight (PvE). Each game names and themes its own.
 * The number of levels is the pack's max level. Not depleted: every march meets the full army.
 */
export const EncounterDefSchema = z.object({
    id,
    /** One-way travel time; a march returns after the same time again. */
    travelSeconds: z.number().int().positive(),
    levels: z.array(EncounterLevelSchema).min(1),
});

export const ContentPackSchema = z
    .object({
        resources: z.array(ResourceDefSchema).min(1),
        buildings: z.array(BuildingDefSchema),
        units: z.array(UnitDefSchema).default([]),
        /** Damage multiplier by attacker class, then target class. A missing entry means 1. */
        classDamage: z.record(id, z.record(id, z.number().nonnegative())).default({}),
        encounters: z.array(EncounterDefSchema).default([]),
        colony: ColonySettingsSchema.default({ grants: { marches: 1 } }),
    })
    .superRefine((pack, ctx) => {
        const resourceIds = new Set<string>();
        pack.resources.forEach((r, i) => {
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
            });
        });
    });

export type ResourceDef = z.infer<typeof ResourceDefSchema>;
export type BuildingLevel = z.infer<typeof BuildingLevelSchema>;
export type BuildingDef = z.infer<typeof BuildingDefSchema>;
export type UnitDef = z.infer<typeof UnitDefSchema>;
/** Summed grants. `marchSize` is null when no source sets it: no cap. */
export type Grants = { marches: number; marchSize: number | null };
export type EncounterLevel = z.infer<typeof EncounterLevelSchema>;
export type EncounterDef = z.infer<typeof EncounterDefSchema>;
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
}): ContentPack {
    const result = ContentPackSchema.safeParse(files);
    if (!result.success) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack:\n${z.prettifyError(result.error)}`
        );
    }
    return result.data;
}
