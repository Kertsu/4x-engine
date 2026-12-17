import { defineErrors } from "../shared/domain-error.js";

/** Why a valid pack may not run on a database that has run others. */
export const PackErrors = defineErrors({
    PACK_DOWNGRADE: "internal",
    PACK_ID_MISMATCH: "internal",
    PACK_VERSION_REUSED: "internal",
});
