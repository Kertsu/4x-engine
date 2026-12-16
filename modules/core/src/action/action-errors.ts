import { defineErrors } from "../shared/domain-error.js";

export const ActionErrors = defineErrors({
    IDEMPOTENCY_KEY_REQUIRED: "invalid",
    IDEMPOTENCY_KEY_REUSED: "conflict",
});
