import { defineErrors } from "../shared/domain-error.js";

export const DropErrors = defineErrors({
    UNKNOWN_DROP: "not_found",
});
