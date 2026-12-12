import { defineErrors } from "../shared/domain-error.js";

export const ReceiptErrors = defineErrors({
    UNKNOWN_RECEIPT_PROVIDER: "invalid",
    UNKNOWN_PRODUCT: "invalid",
    INVALID_RECEIPT: "invalid",
    RECEIPT_VOIDED: "conflict",
    RECEIPT_ACCOUNT_MISMATCH: "unauthorized",
});
