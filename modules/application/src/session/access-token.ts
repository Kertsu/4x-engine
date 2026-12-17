import { createHmac } from "node:crypto";

import type { VerifiedAccess } from "@4x-engine/core";

import { safeEquals } from "../shared/safe-equals.js";

/**
 * Signed together with the payload, so that a token of another kind signed with the same secret,
 * such as a later live ticket, never passes for an access token. A new format gets a new name.
 */
const ACCESS_TOKEN_KIND = "access-token-v1";

/** Far longer than any token this server issues; a longer one isn't read at all. */
const MAX_TOKEN_LENGTH = 512;

const MS_PER_EXP_UNIT = 1000;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The last second a date can hold. */
const MAX_EXP = 8_640_000_000_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a payload holds. `exp` is in whole seconds since 1970, as in a JWT. */
type Payload = { accountId: string; sessionId: string; exp: number };

/**
 * Compact access tokens: `<payload>.<signature>`, both base64url. The payload is the JSON of
 * `{ accountId, sessionId, exp }`, and the signature an HMAC-SHA256 with the server's secret of
 * ACCESS_TOKEN_KIND, a dot and the payload as sent.
 */
export class AccessTokens {
    constructor(private readonly secret: string) {}

    /** A token for the session that works until `expiresAt`, rounded down to the second. */
    issue({ accountId, sessionId, expiresAt }: VerifiedAccess): string {
        const exp = Math.floor(expiresAt.getTime() / MS_PER_EXP_UNIT);
        const payload = Buffer.from(JSON.stringify({ accountId, sessionId, exp })).toString(
            "base64url"
        );

        return `${payload}.${this.sign(payload)}`;
    }

    /**
     * What a token this server signed says, whether or not its time is up. Null for anything
     * else: another secret, a changed byte, another kind or encoding, a wrong shape. The signature
     * is checked first, in constant time, so nothing else is read from a forged token.
     */
    read(token: string): VerifiedAccess | null {
        if (token.length > MAX_TOKEN_LENGTH) {
            return null;
        }
        const parts = token.split(".");
        if (parts.length !== 2 || !parts.every((part) => BASE64URL.test(part))) {
            return null;
        }
        const [payload, signature] = parts;
        if (!safeEquals(this.sign(payload), signature)) {
            return null;
        }

        const claims = parseJson(payload);
        if (!isPayload(claims)) {
            return null;
        }
        const { accountId, sessionId, exp } = claims;

        return { accountId, sessionId, expiresAt: new Date(exp * MS_PER_EXP_UNIT) };
    }

    private sign(payload: string): string {
        return createHmac("sha256", this.secret)
            .update(`${ACCESS_TOKEN_KIND}.${payload}`)
            .digest("base64url");
    }
}

function parseJson(payload: string): unknown {
    try {
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
        return null;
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
