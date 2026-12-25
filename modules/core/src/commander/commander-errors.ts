import { defineErrors } from "../shared/domain-error.js";

export const CommanderErrors = defineErrors({
    UNKNOWN_COMMANDER: "invalid",
    /** The pack gives the commander no `synthesize`. */
    NOT_SYNTHESIZABLE: "conflict",
    COMMANDER_NOT_OWNED: "conflict",
    /** The request asks for another star than the one after those the commander has. */
    NOT_NEXT_STAR: "conflict",
    MAX_STARS_REACHED: "conflict",
});
