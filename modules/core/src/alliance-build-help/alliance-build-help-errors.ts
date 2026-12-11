import { defineErrors } from "../shared/domain-error.js";

export const AllianceBuildHelpErrors = defineErrors({
    ALLIANCE_BUILD_HELP_DISABLED: "not_found",
    UNKNOWN_ACTIVE_UPGRADE: "not_found",
    UNKNOWN_BUILD_HELP_REQUEST: "not_found",
    BUILD_HELP_ALREADY_REQUESTED: "conflict",
    BUILD_HELP_SELF: "conflict",
    BUILD_HELP_ALREADY_GIVEN: "conflict",
    BUILD_HELP_LIMIT_REACHED: "conflict",
});
