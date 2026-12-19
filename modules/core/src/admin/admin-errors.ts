import { defineErrors } from "../shared/domain-error.js";

/** Codes of every admin route, whatever its feature. */
export const AdminErrors = defineErrors({
    /** The call has no `X-Admin-Actor`, or one that is empty or longer than 100 characters. */
    ADMIN_ACTOR_REQUIRED: "invalid",
});
