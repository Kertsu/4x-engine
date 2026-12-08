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

export const ContentPackSchema = z
    .object({
        resources: z.array(ResourceDefSchema).min(1),
        buildings: z.array(BuildingDefSchema),
        units: z.array(UnitDefSchema).default([]),
        /** Damage multiplier by attacker class, then target class. A missing entry means 1. */
        classDamage: z.record(id, z.record(id, z.number().nonnegative())).default({}),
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
    });

export type ResourceDef = z.infer<typeof ResourceDefSchema>;
export type BuildingLevel = z.infer<typeof BuildingLevelSchema>;
export type BuildingDef = z.infer<typeof BuildingDefSchema>;
export type UnitDef = z.infer<typeof UnitDefSchema>;
export type ContentPack = z.infer<typeof ContentPackSchema>;

/** Validates already-parsed pack files. Reading them from disk is the caller's job (core does no I/O). */
export function parseContentPack(files: {
    resources: unknown;
    buildings: unknown;
    /** Optional: a pack without units.json passes undefined. */
    units?: unknown;
    /** Optional: a pack without classDamage.json passes undefined. */
    classDamage?: unknown;
}): ContentPack {
    const result = ContentPackSchema.safeParse(files);
    if (!result.success) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack:\n${z.prettifyError(result.error)}`
        );
    }
    return result.data;
}
