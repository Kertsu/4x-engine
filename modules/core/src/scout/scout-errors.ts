import { defineErrors } from "../shared/domain-error.js";

export const ScoutErrors = defineErrors({
    UNKNOWN_COLONY: "invalid",
    ALLIED_TARGET: "conflict",
    TARGET_SHIELDED: "conflict",
    SCOUTING_NOT_ALLOWED: "forbidden",
    SCOUT_LIMIT_REACHED: "conflict",
    SCOUT_NOT_RECALLABLE: "conflict",
});
