import { defineErrors } from "../shared/domain-error.js";

/**
 * Codes of the session checks. Each tells a client what to do next: ACCESS_TOKEN_EXPIRED means
 * refresh; the others mean sign in again.
 */
export const SessionErrors = defineErrors({
    ACCESS_TOKEN_EXPIRED: "unauthorized",
});
