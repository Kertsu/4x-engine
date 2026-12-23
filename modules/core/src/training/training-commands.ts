import type { Base, TrainingJob } from "../base/base.js";
import { builtLevelsOf } from "../base/economy.js";
import { grantsAt } from "../base/grants.js";
import { deductItems, deductResources } from "../base/inventory.js";
import { requireLevels } from "../base/requirements.js";
import type { BuildingLevel, ContentPack, UnitDef } from "../content/content-pack.js";
import { requireNotRetired } from "../content/retired.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { TrainingErrors } from "./training-errors.js";
import { getUnit, requireValidCount } from "./unit.js";

/**
 * Starts training on a settled base: validates, deducts count × cost and occupies the queue.
 * Each training building runs its own queue, up to the `trainingQueues` grant jobs at once,
 * however many instances of it are built.
 *
 * Throws `UNKNOWN_UNIT`, `RETIRED` for a retired unit (its trained units, and a job already
 * training, are unaffected), `INVALID_COUNT`, `TRAINING_BUSY` when the unit's building has no free
 * queue, `TRAINING_BUILDING_NOT_BUILT` when no instance of that building is built,
 * `TRAINING_CAPACITY_EXCEEDED` for more than its built instances train per job together,
 * `PREREQUISITE_NOT_MET`, and `INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`.
 */
export function startTraining(
    pack: ContentPack,
    base: Base,
    { id, unitId, count }: Pick<TrainingJob, "id" | "unitId" | "count">,
    now: Date
): Base {
    const settled = settle(pack, base, now);
    const unit = getUnit(pack, unitId);
    requireNotRetired("unit", unit);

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
    const building = pack.buildings.find((candidate) => candidate.id === unit.trainedIn);
    const built = building ? builtLevelsOf(building, base.buildings) : [];
    if (built.length === 0) {
        throw TrainingErrors.TRAINING_BUILDING_NOT_BUILT(`requires ${unit.trainedIn}`);
    }

    const capacity = trainCapacityOf(built);
    if (capacity !== undefined && count > capacity) {
        throw TrainingErrors.TRAINING_CAPACITY_EXCEEDED(
            `${unit.trainedIn} trains at most ${capacity} per job`
        );
    }
}

/**
 * The most units one job may hold in a building with these built instances: their summed
 * `trainCapacity`, or undefined (no limit) when any of them has none.
 */
function trainCapacityOf(built: ReadonlyArray<BuildingLevel>): number | undefined {
    let capacity = 0;
    for (const level of built) {
        if (level.trainCapacity === undefined) {
            return undefined;
        }
        capacity += level.trainCapacity;
    }

    return capacity;
}
