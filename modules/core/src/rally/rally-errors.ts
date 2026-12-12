import { defineErrors } from "../shared/domain-error.js";

export const RallyErrors = defineErrors({
    INVALID_RALLY_WAIT: "invalid",
    RALLY_REQUIRED: "conflict",
    RALLY_NOT_GATHERING: "conflict",
    NOT_ALLIED: "conflict",
    OWN_RALLY: "conflict",
    ALREADY_JOINED: "conflict",
    RALLY_TOO_FAR: "conflict",
    RALLY_FULL: "conflict",
});
