import { defineErrors } from "../shared/domain-error.js";

export const SignInErrors = defineErrors({
    SIGN_IN_DISABLED: "not_found",
    ALREADY_SIGNED_IN: "conflict",
});
