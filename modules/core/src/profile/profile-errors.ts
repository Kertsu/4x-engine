import { defineErrors } from "../shared/domain-error.js";

export const ProfileErrors = defineErrors({
    NAME_TAKEN: "conflict",
    INVALID_NAME: "invalid",
    NAME_NOT_ALLOWED: "invalid",
    RENAME_NOT_ALLOWED: "forbidden",
    RENAME_COOLDOWN: "conflict",
    MOTTO_NOT_ALLOWED: "invalid",
    INVALID_MOTTO: "invalid",
    UNKNOWN_COSMETIC: "invalid",
    COSMETIC_LOCKED: "forbidden",
    ALREADY_UNLOCKED: "conflict",
});
