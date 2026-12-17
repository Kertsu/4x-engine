import { createHash, randomBytes } from "node:crypto";

/** 256 bits: no one guesses that. */
const SECRET_BYTES = 32;

/**
 * A new refresh token, `<session id>.<secret>`, and the hash of its secret, which is all the
 * database keeps. The session id lets a refresh lock its session before it looks at the secret.
 */
export function newRefreshToken(sessionId: string): { token: string; hash: string } {
    const secret = randomBytes(SECRET_BYTES).toString("base64url");

    return { token: `${sessionId}.${secret}`, hash: hashOfSecret(secret) };
}

/** A plain SHA-256 is enough: the secret is random, so there is nothing to look up. */
function hashOfSecret(secret: string): string {
    return createHash("sha256").update(secret).digest("hex");
}
