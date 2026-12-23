import { createHmac } from "node:crypto";

import { safeEquals } from "./safe-equals.js";

/** Far longer than any token this server issues; a longer one isn't read at all. */
const MAX_TOKEN_LENGTH = 512;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Compact signed tokens of one kind: `<payload>.<signature>`, both base64url. The payload is JSON,
 * and the signature an HMAC-SHA256 with the server's secret of the kind, a dot and the payload as
 * sent. The kind is signed too, so that a token of another kind signed with the same secret never
 * passes for this one. A new format gets a new name.
 */
export class SignedTokens {
    constructor(
        private readonly kind: string,
        private readonly secret: string
    ) {}

    issue(claims: object): string {
        const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");

        return `${payload}.${this.sign(payload)}`;
    }

    /**
     * The claims of a token this server signed. Null for anything else: another secret, a changed
     * byte, another kind or encoding. The signature is checked first, in constant time, so nothing
     * else is read from a forged token.
     */
    read(token: string): unknown {
        if (token.length > MAX_TOKEN_LENGTH) {
            return null;
        }
        const parts = token.split(".");
        if (parts.length !== 2 || !parts.every((part) => BASE64URL.test(part))) {
            return null;
        }
        const [payload, signature] = parts;

        return safeEquals(this.sign(payload), signature) ? parseJson(payload) : null;
    }

    private sign(payload: string): string {
        return createHmac("sha256", this.secret)
            .update(`${this.kind}.${payload}`)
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
