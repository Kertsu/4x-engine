import { defineErrors } from "../shared/domain-error.js";

export const ReinforcementErrors = defineErrors({
    NOT_ALLIED: "conflict",
    GARRISON_FULL: "conflict",
    ALREADY_REINFORCING: "conflict",
    REINFORCEMENT_NOT_RECALLABLE: "conflict",
});
