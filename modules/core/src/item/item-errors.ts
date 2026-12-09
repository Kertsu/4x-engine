import { defineErrors } from "../shared/domain-error.js";

export const ItemErrors = defineErrors({
    UNKNOWN_ITEM: "invalid",
    INSUFFICIENT_ITEMS: "conflict",
    INVALID_TARGET: "invalid",
});
