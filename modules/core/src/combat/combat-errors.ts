import { defineErrors } from "../shared/domain-error.js";

export const CombatErrors = defineErrors({
    UNIT_CANNOT_FIGHT: "invalid",
    INVALID_COUNT: "invalid",
    INVALID_MODIFIER: "invalid",
    RALLY_LEADER_MISSING: "invalid",
    GARRISON_HOST_MISSING: "invalid",
});
