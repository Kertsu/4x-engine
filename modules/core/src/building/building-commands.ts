import { BaseErrors, QueueErrors } from "../base/base-errors.js";
import type { Base, BuildJob } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import { deductItems, deductResources } from "../base/inventory.js";
import { requireLevels } from "../base/requirements.js";
import type { BuildingDef, ContentPack } from "../content/content-pack.js";
import { requireNotRetired } from "../content/retired.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { buildSlotRequirements, resolveSlot, slotLevels } from "./building-slots.js";

/** What a build asks for: the job's id, the building and the slot, if the request named one. */
export type BuildOrder = Pick<BuildJob, "id" | "buildingId"> & { slot?: number };

/**
 * Starts an upgrade of one instance on a settled base: validates, deducts the cost and occupies
 * the queue. Building a slot is its 0→1 upgrade, which needs the slot's own `requires` too.
 *
 * Throws `UNKNOWN_BUILDING` for a building the pack doesn't have, `RETIRED` for one it retired (a
 * queued upgrade of it still finishes), `SLOT_REQUIRED` or
 * `UNKNOWN_SLOT` for a slot missing or not in the pack, `QUEUE_BUSY` when every build queue is
 * taken, `ALREADY_QUEUED` for a slot being built, `MAX_LEVEL_REACHED` at its last level,
 * `PREREQUISITE_NOT_MET` for a level the base may not start yet, and `INSUFFICIENT_RESOURCES` or
 * `INSUFFICIENT_ITEMS` when it can't pay.
 */
export function startUpgrade(pack: ContentPack, base: Base, order: BuildOrder, now: Date): Base {
    const { id, buildingId } = order;
    const settled = settle(pack, base, now);
    const building = getBuilding(pack, buildingId);
    requireNotRetired("building", building);
    const slot = resolveSlot(building, order.slot);

    if (settled.buildQueue.length >= grantsAt(pack, settled, now).buildQueues) {
        throw BaseErrors.QUEUE_BUSY();
    }
    if (settled.buildQueue.some((job) => job.buildingId === buildingId && job.slot === slot)) {
        throw QueueErrors.ALREADY_QUEUED(`${buildingId} slot ${slot} is already being built`);
    }

    const currentLevel = slotLevels(building, settled.buildings)[slot];
    const targetLevel = currentLevel + 1;
    const level = building.levels[targetLevel - 1];
    if (!level) {
        throw BaseErrors.MAX_LEVEL_REACHED();
    }

    requireLevels(
        settled,
        currentLevel === 0 ? buildSlotRequirements(building, slot) : level.requires
    );

    return {
        ...settled,
        resources: deductResources(settled.resources, level.cost),
        items: deductItems(settled.items, level.itemCost),
        buildQueue: [
            ...settled.buildQueue,
            {
                id,
                buildingId,
                slot,
                targetLevel,
                startedAt: now,
                endsAt: addSeconds(now, level.buildSeconds),
            },
        ],
    };
}

/** Throws `UNKNOWN_BUILDING` for a building the pack doesn't have. */
function getBuilding(pack: ContentPack, buildingId: string): BuildingDef {
    const building = pack.buildings.find((candidate) => candidate.id === buildingId);

    if (!building) {
        throw BaseErrors.UNKNOWN_BUILDING(`unknown building "${buildingId}"`);
    }

    return building;
}
