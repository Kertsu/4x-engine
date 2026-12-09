import { defineErrors } from "../shared/domain-error.js";

export const TrainingErrors = defineErrors({
    UNKNOWN_UNIT: "invalid",
    INVALID_COUNT: "invalid",
    TRAINING_BUSY: "conflict",
    TRAINING_BUILDING_NOT_BUILT: "conflict",
    TRAINING_CAPACITY_EXCEEDED: "conflict",
});
