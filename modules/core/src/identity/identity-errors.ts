import { defineErrors } from "../shared/domain-error.js";

export const IdentityErrors = defineErrors({
    /** This server has no provider of that name. */
    UNKNOWN_IDENTITY_PROVIDER: "invalid",
    /** The provider refused the credential: malformed, weak, forged or expired. */
    INVALID_CREDENTIAL: "unauthorized",
});
