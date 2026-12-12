import { defineErrors } from "../shared/domain-error.js";

export const TransferErrors = defineErrors({
    TRANSFERS_NOT_ALLOWED: "forbidden",
    TOO_MANY_TRANSFERS: "conflict",
    TRANSFER_TOO_LARGE: "invalid",
    NOT_SAME_ALLIANCE: "conflict",
    CANNOT_TRANSFER_TO_SELF: "invalid",
    INVALID_TRANSFER_RESOURCES: "invalid",
    RESOURCE_NOT_TRANSFERABLE: "invalid",
});
