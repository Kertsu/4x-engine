import { defineErrors } from "../shared/domain-error.js";

export const HealErrors = defineErrors({
    HEAL_BUSY: "conflict",
    INSUFFICIENT_WOUNDED: "conflict",
});
