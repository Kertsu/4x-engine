import type { VerifiedIdentity } from "./identity.js";

/**
 * A way to prove who a player is, such as a device secret or a store account's ID token. Core
 * knows no provider: the server registers each under its name, as it does receipt providers.
 */
export type IdentityProvider = {
    /**
     * Who holds `credential`, whatever the client sent as it. Throws `INVALID_CREDENTIAL` for one
     * that proves nothing, with a message that never repeats any of it.
     */
    verify(credential: unknown): Promise<VerifiedIdentity>;
};
