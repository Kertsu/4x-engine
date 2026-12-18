import { DomainError, defineErrors } from "../shared/domain-error.js";

export const AccountErrors = defineErrors({
    /** `POST /accounts` works only on a server with DEV_AUTH=true. */
    DEV_AUTH_OFF: "forbidden",
    /** A ban's `until` isn't after now: it would have ended before it started. */
    BAN_ENDS_IN_PAST: "invalid",
});

/**
 * `ACCOUNT_BANNED`: an operator banned the account, so it can't sign in or refresh until `until`
 * (null: never). The reason is a code, never the operator's note or name.
 */
export class AccountBanned extends DomainError {
    constructor(
        readonly until: Date | null,
        readonly reasonCode: string
    ) {
        super("ACCOUNT_BANNED", "forbidden", "the account is banned", {
            until: until?.toISOString() ?? null,
            reasonCode,
        });
    }
}
