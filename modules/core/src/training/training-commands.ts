import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import { requireLevels } from "../colony/requirements.js";
import type { ContentPack, UnitDef } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { TrainingErrors } from "./training-errors.js";
import { getUnit, requireValidCount } from "./unit.js";

/**
 * Starts training on a settled colony: validates, deducts count × cost and occupies the queue.
 * Each training building runs its own queue, up to the `trainingQueues` grant jobs at once.
 *
 * Throws `UNKNOWN_UNIT`, `INVALID_COUNT`, `TRAINING_BUSY` when the unit's building has no free
 * queue, `TRAINING_BUILDING_NOT_BUILT`, `TRAINING_CAPACITY_EXCEEDED` for more than the building
 * trains per job, `PREREQUISITE_NOT_MET`, and `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`.
 */
export function startTraining(
    pack: ContentPack,
    colony: Colony,
    unitId: string,
    count: number,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const unit = getUnit(pack, unitId);

    requireValidCount(count);
    requireFreeTrainingQueue(pack, settled, unit, now);
    requireTrainingBuilding(pack, settled, unit, count);
    requireLevels(settled, unit.requires);

    return {
        ...settled,
        resources: deductResources(settled.resources, unit.trainCost, count),
        items: deductItems(settled.items, unit.itemCost, count),
        trainingQueue: [
            ...settled.trainingQueue,
            { unitId, count, startedAt: now, endsAt: addSeconds(now, count * unit.trainSeconds) },
        ],
    };
}

function requireFreeTrainingQueue(pack: ContentPack, colony: Colony, unit: UnitDef, now: Date) {
    const busyQueues = colony.trainingQueue.filter(
        (job) =>
            pack.units.find((candidate) => candidate.id === job.unitId)?.trainedIn ===
            unit.trainedIn
    ).length;

    if (busyQueues >= grantsAt(pack, colony, now).trainingQueues) {
        throw TrainingErrors.TRAINING_BUSY(`${unit.trainedIn} is already training`);
    }
}

function requireTrainingBuilding(pack: ContentPack, colony: Colony, unit: UnitDef, count: number) {
    const buildingLevel = colony.buildings[unit.trainedIn] ?? 0;
    if (buildingLevel < 1) {
        throw TrainingErrors.TRAINING_BUILDING_NOT_BUILT(`requires ${unit.trainedIn}`);
    }

    const capacity = pack.buildings.find((building) => building.id === unit.trainedIn)?.levels[
        buildingLevel - 1
    ]?.trainCapacity;
    if (capacity !== undefined && count > capacity) {
        throw TrainingErrors.TRAINING_CAPACITY_EXCEEDED(
            `${unit.trainedIn} trains at most ${capacity} per job`
        );
    }
}
