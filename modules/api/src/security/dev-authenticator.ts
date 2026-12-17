import { createHmac } from "node:crypto";

import { safeEquals } from "@4x-engine/application";
import type { Authenticator } from "@4x-engine/core";

const TOKEN_SEPARATOR = ".";

/**
 * Dev-only auth: the token is the account id signed with a server secret.
 * It proves who you are but never expires; replace it with a real Authenticator before launch.
 */
export class DevAuthenticator implements Authenticator {
    constructor(private readonly secret: string) {}

    async issueToken(accountId: string): Promise<string> {
        return `${accountId}${TOKEN_SEPARATOR}${this.sign(accountId)}`;
    }

    async verify(token: string): Promise<string | null> {
        const [accountId, signature] = token.split(TOKEN_SEPARATOR);
        if (!accountId || !signature) {
            return null;
        }

        return safeEquals(this.sign(accountId), signature) ? accountId : null;
    }

    private sign(accountId: string): string {
        return createHmac("sha256", this.secret).update(accountId).digest("base64url");
    }
}
