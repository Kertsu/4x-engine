import { defineErrors } from "../shared/domain-error.js";

export const WorldErrors = defineErrors({
    UNKNOWN_MATCH: "not_found",
    UNKNOWN_MATCH_FORMAT: "invalid",
    INVALID_MATCH: "invalid",
    UNKNOWN_SEASON: "not_found",
    INVALID_SEASON: "invalid",
    SEASON_CLOSED: "conflict",
    UNKNOWN_WORLD: "not_found",
});
