import { defineErrors } from "../shared/domain-error.js";

export const QuestErrors = defineErrors({
    UNKNOWN_QUEST: "not_found",
    QUEST_UNAVAILABLE: "conflict",
    UNKNOWN_STEP: "invalid",
    QUEST_LOCKED: "conflict",
    STEP_NOT_REACHED: "conflict",
    ALREADY_CLAIMED: "conflict",
});
