import { defineErrors } from "../shared/domain-error.js";

export const CommanderErrors = defineErrors({
    UNKNOWN_COMMANDER: "invalid",
});
