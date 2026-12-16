import { BaseErrors, QueueErrors } from "../base/base-errors.js";
import type { Base, BuildJob } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import { deductItems, deductResources } from "../base/inventory.js";
import { requireLevels } from "../base/requirements.js";
import type { BuildingDef, ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";

/**
 * Starts an upgrade on a settled base: validates, deducts the cost and occupies the queue.
 *
 * Throws `UNKNOWN_BUILDING` for a building the pack doesn't have, `QUEUE_BUSY` when every build
 * queue is taken, `ALREADY_QUEUED` for a building being built, `MAX_LEVEL_REACHED` at its last
 * level, `PREREQUISITE_NOT_MET` for a level the base may not start yet, and
 * `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when it can't pay.
 */
export function startUpgrade(
    pack: ContentPack,
    base: Base,
    { id, buildingId }: Pick<BuildJob, "id" | "buildingId">,
    now: Date
): Base {
    const settled = settle(pack, base, now);
    const building = getBuilding(pack, buildingId);

    if (settled.buildQueue.length >= grantsAt(pack, settled, now).buildQueues) {
        throw BaseErrors.QUEUE_BUSY();
    }
    if (settled.buildQueue.some((job) => job.buildingId === buildingId)) {
        throw QueueErrors.ALREADY_QUEUED(`${buildingId} is already being built`);
    }

    const [currentLevel = 0] = settled.buildings[buildingId] ?? [];
    const targetLevel = currentLevel + 1;
    const level = building.levels[targetLevel - 1];
    if (!level) {
        throw BaseErrors.MAX_LEVEL_REACHED();
    }

    requireLevels(settled, level.requires);

    return {
        ...settled,
        resources: deductResources(settled.resources, level.cost),
        items: deductItems(settled.items, level.itemCost),
        buildQueue: [
            ...settled.buildQueue,
            {
                id,
                buildingId,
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
