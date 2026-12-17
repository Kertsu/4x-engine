import { createHash, randomBytes } from "node:crypto";

/** 256 bits: no one guesses that. */
const SECRET_BYTES = 32;

/** `<session id>.<secret>`: a UUID, then 32 bytes in base64url without padding. */
const REFRESH_TOKEN =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

/**
 * A new refresh token, `<session id>.<secret>`, and the hash of its secret, which is all the
 * database keeps. The session id lets a refresh lock its session before it looks at the secret.
 */
export function newRefreshToken(sessionId: string): { token: string; hash: string } {
    const secret = randomBytes(SECRET_BYTES).toString("base64url");

    return { token: `${sessionId}.${secret}`, hash: hashOfSecret(secret) };
}

/**
 * The session a refresh token names and the hash of its secret, or null for anything that isn't
 * shaped like one, such as an access token. Says nothing about whether it was ever issued.
 */
export function readRefreshToken(token: string): { sessionId: string; hash: string } | null {
    const match = REFRESH_TOKEN.exec(token);

    return match ? { sessionId: match[1], hash: hashOfSecret(match[2]) } : null;
}

/** A plain SHA-256 is enough: the secret is random, so there is nothing to look up. */
function hashOfSecret(secret: string): string {
    return createHash("sha256").update(secret).digest("hex");
}
