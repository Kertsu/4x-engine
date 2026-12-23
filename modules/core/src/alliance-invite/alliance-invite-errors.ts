import { defineErrors } from "../shared/domain-error.js";

export const AllianceInviteErrors = defineErrors({
    UNKNOWN_BASE: "invalid",
    UNKNOWN_INVITE: "not_found",
    INVITE_LIMIT_REACHED: "conflict",
});
