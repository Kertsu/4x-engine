import type { Base, TrainingJob } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import { deductItems, deductResources } from "../base/inventory.js";
import { requireLevels } from "../base/requirements.js";
import type { ContentPack, UnitDef } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { TrainingErrors } from "./training-errors.js";
import { getUnit, requireValidCount } from "./unit.js";

/**
 * Starts training on a settled base: validates, deducts count × cost and occupies the queue.
 * Each training building runs its own queue, up to the `trainingQueues` grant jobs at once.
 *
 * Throws `UNKNOWN_UNIT`, `INVALID_COUNT`, `TRAINING_BUSY` when the unit's building has no free
 * queue, `TRAINING_BUILDING_NOT_BUILT`, `TRAINING_CAPACITY_EXCEEDED` for more than the building
 * trains per job, `PREREQUISITE_NOT_MET`, and `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`.
 */
export function startTraining(
    pack: ContentPack,
    base: Base,
    { id, unitId, count }: Pick<TrainingJob, "id" | "unitId" | "count">,
    now: Date
): Base {
    const settled = settle(pack, base, now);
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
            {
                id,
                unitId,
                count,
                startedAt: now,
                endsAt: addSeconds(now, count * unit.trainSeconds),
            },
        ],
    };
}

function requireFreeTrainingQueue(pack: ContentPack, base: Base, unit: UnitDef, now: Date) {
    const busyQueues = base.trainingQueue.filter(
        (job) =>
            pack.units.find((candidate) => candidate.id === job.unitId)?.trainedIn ===
            unit.trainedIn
    ).length;

    if (busyQueues >= grantsAt(pack, base, now).trainingQueues) {
        throw TrainingErrors.TRAINING_BUSY(`${unit.trainedIn} is already training`);
    }
}

function requireTrainingBuilding(pack: ContentPack, base: Base, unit: UnitDef, count: number) {
    const buildingLevel = Math.max(0, ...(base.buildings[unit.trainedIn] ?? []));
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
