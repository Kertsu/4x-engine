import { defineErrors } from "../shared/domain-error.js";

export const PrizeErrors = defineErrors({
    UNKNOWN_PRIZE: "not_found",
    PRIZE_ALREADY_CLAIMED: "conflict",
});
