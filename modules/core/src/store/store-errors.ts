import { defineErrors } from "../shared/domain-error.js";

export const StoreErrors = defineErrors({
    UNKNOWN_OFFER: "invalid",
    OFFER_UNAVAILABLE: "conflict",
    PURCHASE_LIMIT_REACHED: "conflict",
});
