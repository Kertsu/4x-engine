import { defineErrors } from "../shared/domain-error.js";

/**
 * Why a valid pack may not run on a database that has run others, why a client can't have one of
 * its files, and why a server whose pack is no longer the active one takes no request.
 */
export const PackErrors = defineErrors({
    PACK_DOWNGRADE: "internal",
    PACK_ID_MISMATCH: "internal",
    /** An id that a pack of this database defined is gone. Ids are retired, never removed. */
    PACK_ID_REMOVED: "internal",
    /** A list whose places bases refer to, such as a building's levels, got shorter. */
    PACK_LIST_SHRUNK: "internal",
    /** The game's days or weeks start at another time than with the active pack. */
    PACK_TIME_CHANGED: "internal",
    PACK_VERSION_REUSED: "internal",
    /** Another server made its pack the active one, so this one only waits to be stopped. */
    PACK_OUTDATED: "unavailable",
    /** No file a client may get has this key on this server. */
    UNKNOWN_PACK_FILE: "not_found",
});
