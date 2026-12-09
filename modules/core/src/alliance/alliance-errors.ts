import { defineErrors } from "../shared/domain-error.js";

export const AllianceErrors = defineErrors({
    ALREADY_IN_ALLIANCE: "conflict",
    NOT_IN_ALLIANCE: "conflict",
    ALLIANCE_FULL: "conflict",
    ALLIANCE_COOLDOWN: "conflict",
    NOT_LEADER: "conflict",
    UNKNOWN_ALLIANCE: "not_found",
    UNKNOWN_MEMBER: "invalid",
    UNKNOWN_REQUEST: "not_found",
});
