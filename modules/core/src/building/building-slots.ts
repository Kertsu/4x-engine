import { BaseErrors } from "../base/base-errors.js";
import type { Base } from "../base/base.js";
import { unmetRequirements } from "../base/requirements.js";
import type { BuildingDef, ContentPack, Requirement } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";

/** How many instances the pack lets a base build: one for a building without `slots`. */
export function slotCount(building: BuildingDef): number {
    return building.slots?.length ?? 1;
}

/**
 * The level of every instance of `building`, one per slot the pack has and one per instance the
 * base has beyond them. A slot the base was saved without reads as 0.
 */
export function slotLevels(building: BuildingDef, buildings: Base["buildings"]): Array<number> {
    const stored = buildings[building.id] ?? [];

    return Array.from(
        { length: Math.max(stored.length, slotCount(building)) },
        (_, slot) => stored[slot] ?? 0
    );
}

/** `levels` with `slot` at `level`; a slot between the last stored one and it reads as 0. */
export function withSlotLevel(levels: ReadonlyArray<number>, slot: number, level: number) {
    return Array.from({ length: Math.max(levels.length, slot + 1) }, (_, index) =>
        index === slot ? level : (levels[index] ?? 0)
    );
}

/**
 * The slot a request names, or 0 for a single-slot building that names none.
 *
 * Throws `SLOT_REQUIRED` when a building with several slots gets none, and `UNKNOWN_SLOT` for a
 * slot the pack doesn't have.
 */
export function resolveSlot(building: BuildingDef, slot: number | undefined): number {
    if (slot === undefined) {
        if (slotCount(building) > 1) {
            throw BaseErrors.SLOT_REQUIRED(`${building.id} has several slots: name one`);
        }
        return 0;
    }
    if (!Number.isInteger(slot) || slot < 0 || slot >= slotCount(building)) {
        throw BaseErrors.UNKNOWN_SLOT(`${building.id} has no slot ${slot}`);
    }

    return slot;
}

/** What building `slot`, the 0→1 upgrade, requires: the slot's own `requires`, then level 1's. */
export function buildSlotRequirements(building: BuildingDef, slot: number): Array<Requirement> {
    return [...(building.slots?.[slot]?.requires ?? []), ...building.levels[0].requires];
}

/**
 * For every building, one entry per instance as `slotLevels` lists them: whether it is built, or
 * its requirements for being built are met now. A slot the pack no longer has, or any slot of a
 * retired building, stays locked unless it is built. Costs and queues aren't looked at.
 */
export function slotsUnlocked(
    pack: ContentPack,
    base: Pick<Base, "buildings" | "research">
): Record<string, Array<boolean>> {
    return Object.fromEntries(
        pack.buildings.map((building) => [
            building.id,
            slotLevels(building, base.buildings).map(
                (level, slot) =>
                    level > 0 ||
                    (slot < slotCount(building) &&
                        !isRetired(building) &&
                        unmetRequirements(base, buildSlotRequirements(building, slot)).length === 0)
            ),
        ])
    );
}
