import { defineErrors } from "../shared/domain-error.js";

export const VipErrors = defineErrors({
    ALREADY_CLAIMED: "conflict",
    NO_VIP_DAILY_REWARD: "not_found",
});
