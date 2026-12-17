import { defineErrors } from "../shared/domain-error.js";

export const AccountErrors = defineErrors({
    /** `POST /accounts` works only on a server with DEV_AUTH=true. */
    DEV_AUTH_OFF: "forbidden",
});
