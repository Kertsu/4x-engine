import { defineErrors } from "../shared/domain-error.js";

export const BaseErrors = defineErrors({
    BASE_LIMIT_REACHED: "conflict",
    UNKNOWN_BUILDING: "invalid",
    /** A build of a building with several slots that doesn't name one. */
    SLOT_REQUIRED: "invalid",
    UNKNOWN_SLOT: "invalid",
    MAX_LEVEL_REACHED: "conflict",
    QUEUE_BUSY: "conflict",
    INSUFFICIENT_RESOURCES: "conflict",
    PREREQUISITE_NOT_MET: "conflict",
});

/** A concurrent insert claimed the block picked for this base. */
export class BaseBlockTaken extends Error {}

/** A building or research that is already in its queue can't be queued again until it ends. */
export const QueueErrors = defineErrors({ ALREADY_QUEUED: "conflict" });
