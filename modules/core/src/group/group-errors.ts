import { defineErrors } from "../shared/domain-error.js";

export const GroupErrors = defineErrors({
    UNKNOWN_MATCH: "not_found",
    UNKNOWN_MATCH_FORMAT: "invalid",
    INVALID_MATCH: "invalid",
});
