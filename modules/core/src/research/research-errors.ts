import { defineErrors } from "../shared/domain-error.js";

export const ResearchErrors = defineErrors({
    UNKNOWN_RESEARCH: "invalid",
    RESEARCH_BUSY: "conflict",
});
