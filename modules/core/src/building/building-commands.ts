import { ColonyErrors, QueueErrors } from "../colony/colony-errors.js";
import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import { requireLevels } from "../colony/requirements.js";
import type { BuildingDef, ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";

/**
 * Starts an upgrade on a settled colony: validates, deducts the cost and occupies the queue.
 *
 * Throws `UNKNOWN_BUILDING` for a building the pack doesn't have, `QUEUE_BUSY` when every build
 * queue is taken, `ALREADY_QUEUED` for a building being built, `MAX_LEVEL_REACHED` at its last
 * level, `PREREQUISITE_NOT_MET` for a level the colony may not start yet, and
 * `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS` when it can't pay.
 */
export function startUpgrade(
    pack: ContentPack,
    colony: Colony,
    buildingId: string,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const building = getBuilding(pack, buildingId);

    if (settled.buildQueue.length >= grantsAt(pack, settled, now).buildQueues) {
        throw ColonyErrors.QUEUE_BUSY();
    }
    if (settled.buildQueue.some((job) => job.buildingId === buildingId)) {
        throw QueueErrors.ALREADY_QUEUED(`${buildingId} is already being built`);
    }

    const targetLevel = (settled.buildings[buildingId] ?? 0) + 1;
    const level = building.levels[targetLevel - 1];
    if (!level) {
        throw ColonyErrors.MAX_LEVEL_REACHED();
    }

    requireLevels(settled, level.requires);

    return {
        ...settled,
        resources: deductResources(settled.resources, level.cost),
        items: deductItems(settled.items, level.itemCost),
        buildQueue: [
            ...settled.buildQueue,
            {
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
        throw ColonyErrors.UNKNOWN_BUILDING(`unknown building "${buildingId}"`);
    }

    return building;
}
