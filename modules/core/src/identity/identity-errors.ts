import { DomainError, defineErrors } from "../shared/domain-error.js";
import type { PublicAccountSummary } from "./identity.js";

export const IdentityErrors = defineErrors({
    /** This server has no provider of that name. */
    UNKNOWN_IDENTITY_PROVIDER: "invalid",
    /** The provider refused the credential: malformed, weak, forged or expired. */
    INVALID_CREDENTIAL: "unauthorized",
    /**
     * The provider couldn't be asked for what it takes to check the credential, such as its keys,
     * so it may be valid: try again later.
     */
    IDENTITY_PROVIDER_UNAVAILABLE: "unavailable",
    /** The account has an identity of that provider already, and a provider has one per account. */
    PROVIDER_ALREADY_LINKED: "conflict",
    /** The account has no identity of that provider. */
    IDENTITY_NOT_LINKED: "not_found",
    /** Unlinking would leave the account with no way to sign in, and wasn't confirmed. */
    LAST_IDENTITY: "conflict",
});

/**
 * `IDENTITY_IN_USE`: the identity belongs to another account, which accounts are never merged
 * into. `account` is only what a player could see of it in game, so the client can offer to
 * switch to it by signing in.
 */
export class IdentityInUse extends DomainError {
    constructor(readonly account: PublicAccountSummary) {
        super("IDENTITY_IN_USE", "conflict", "the identity belongs to another account", {
            account,
        });
    }
}
