import { defineErrors } from "../shared/domain-error.js";

export const ColonyErrors = defineErrors({
    COLONY_LIMIT_REACHED: "conflict",
    UNKNOWN_BUILDING: "invalid",
    MAX_LEVEL_REACHED: "conflict",
    QUEUE_BUSY: "conflict",
    INSUFFICIENT_RESOURCES: "conflict",
    PREREQUISITE_NOT_MET: "conflict",
});

/** A building or research that is already in its queue can't be queued again until it ends. */
export const QueueErrors = defineErrors({ ALREADY_QUEUED: "conflict" });
