import { defineErrors } from "../shared/domain-error.js";

/**
 * Why a valid pack may not run on a database that has run others, and why a client can't have one
 * of its files.
 */
export const PackErrors = defineErrors({
    PACK_DOWNGRADE: "internal",
    PACK_ID_MISMATCH: "internal",
    PACK_VERSION_REUSED: "internal",
    /** No file a client may get has this key on this server. */
    UNKNOWN_PACK_FILE: "not_found",
});
