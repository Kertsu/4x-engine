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

/** levels[i] describes level i + 1: what it costs to reach and what it yields once built. */
export const BuildingLevelSchema = z.object({
    cost: amounts.default({}),
    buildSeconds: z.number().int().nonnegative(),
    productionPerHour: amounts.default({}),
    /** Inputs used while the building runs. If any input is empty the building stops entirely. */
    consumptionPerHour: amounts.default({}),
    /** Settled building levels the colony must have before this level can be started. */
    requires: z.array(z.object({ buildingId: id, level: z.number().int().positive() })).default([]),
    storage: amounts.default({}),
});

export const BuildingDefSchema = z.object({
    id,
    startingLevel: z.number().int().nonnegative().default(0),
    levels: z.array(BuildingLevelSchema).min(1),
});

export const ContentPackSchema = z
    .object({
        resources: z.array(ResourceDefSchema).min(1),
        buildings: z.array(BuildingDefSchema),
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
    });

export type ResourceDef = z.infer<typeof ResourceDefSchema>;
export type BuildingLevel = z.infer<typeof BuildingLevelSchema>;
export type BuildingDef = z.infer<typeof BuildingDefSchema>;
export type ContentPack = z.infer<typeof ContentPackSchema>;

/** Validates already-parsed pack files. Reading them from disk is the caller's job (core does no I/O). */
export function parseContentPack(files: { resources: unknown; buildings: unknown }): ContentPack {
    const result = ContentPackSchema.safeParse(files);
    if (!result.success) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack:\n${z.prettifyError(result.error)}`
        );
    }
    return result.data;
}
