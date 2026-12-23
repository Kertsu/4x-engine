import type { VerifiedAccess } from "@4x-engine/core";

import { SignedTokens } from "../shared/signed-token.js";

const MS_PER_EXP_UNIT = 1000;

/** The last second a date can hold. */
const MAX_EXP = 8_640_000_000_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a payload holds. `exp` is in whole seconds since 1970, as in a JWT. */
type Payload = { accountId: string; sessionId: string; exp: number };

/**
 * Access tokens: signed tokens (see SignedTokens) of the kind `access-token-v1`, whose payload is
 * `{ accountId, sessionId, exp }`.
 */
export class AccessTokens {
    private readonly tokens: SignedTokens;

    constructor(secret: string) {
        this.tokens = new SignedTokens("access-token-v1", secret);
    }

    /** A token for the session that works until `expiresAt`, rounded down to the second. */
    issue({ accountId, sessionId, expiresAt }: VerifiedAccess): string {
        const exp = Math.floor(expiresAt.getTime() / MS_PER_EXP_UNIT);

        return this.tokens.issue({ accountId, sessionId, exp });
    }

    /**
     * What a token this server signed says, whether or not its time is up. Null for anything
     * else, as in `SignedTokens.read`, and for a wrong shape.
     */
    read(token: string): VerifiedAccess | null {
        const claims = this.tokens.read(token);
        if (!isPayload(claims)) {
            return null;
        }
        const { accountId, sessionId, exp } = claims;

        return { accountId, sessionId, expiresAt: new Date(exp * MS_PER_EXP_UNIT) };
    }
}

/** Only a payload this server signed gets here, so this guards against a change of format. */
function isPayload(value: unknown): value is Payload {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const accountId: unknown = Reflect.get(value, "accountId");
    const sessionId: unknown = Reflect.get(value, "sessionId");
    const exp: unknown = Reflect.get(value, "exp");

    return (
        typeof accountId === "string" &&
        UUID.test(accountId) &&
        typeof sessionId === "string" &&
        UUID.test(sessionId) &&
        Number.isSafeInteger(exp) &&
        Number(exp) > 0 &&
        Number(exp) <= MAX_EXP
    );
}
