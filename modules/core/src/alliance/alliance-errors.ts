import { defineErrors } from "../shared/domain-error.js";

export const AllianceErrors = defineErrors({
    ALREADY_IN_ALLIANCE: "conflict",
    NOT_IN_ALLIANCE: "conflict",
    ALLIANCE_FULL: "conflict",
    ALLIANCE_COOLDOWN: "conflict",
    NOT_PERMITTED: "conflict",
    RANK_FULL: "conflict",
    TITLE_FULL: "conflict",
    RANK_TOO_LOW: "conflict",
    WRONG_GROUP: "conflict",
    NAME_TAKEN: "conflict",
    INVALID_NAME: "invalid",
    NAME_NOT_ALLOWED: "invalid",
    UNKNOWN_ALLIANCE: "not_found",
    UNKNOWN_MEMBER: "invalid",
    UNKNOWN_REQUEST: "not_found",
    UNKNOWN_ALLIANCE_REWARD: "not_found",
    UNKNOWN_RANK: "invalid",
    UNKNOWN_TITLE: "invalid",
    DESCRIPTION_TOO_LONG: "invalid",
});
