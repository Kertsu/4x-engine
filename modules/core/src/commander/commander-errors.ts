import { defineErrors } from "../shared/domain-error.js";

export const CommanderErrors = defineErrors({
    UNKNOWN_COMMANDER: "invalid",
    /** The pack gives the commander no `synthesize`. */
    NOT_SYNTHESIZABLE: "conflict",
});
