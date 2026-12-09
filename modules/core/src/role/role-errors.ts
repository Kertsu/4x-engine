import { defineErrors } from "../shared/domain-error.js";

export const RoleErrors = defineErrors({
    UNKNOWN_ROLE: "invalid",
    ROLE_ALREADY_CHOSEN: "conflict",
});
