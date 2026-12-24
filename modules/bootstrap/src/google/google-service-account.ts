import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import { MS_PER_SECOND, SECONDS_PER_HOUR, type Clock } from "@4x-engine/core";
import { z } from "zod";

import { requestJson } from "../receipt/store-http.js";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TOKEN_REFRESH_MARGIN_MS = 30 * MS_PER_SECOND;

const ServiceAccountKeySchema = z.object({
    client_email: z.email(),
    private_key: z.string().min(1),
    private_key_id: z.string().min(1).optional(),
});
const AccessTokenSchema = z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive(),
});

export type GoogleServiceAccountOptions = {
    /** Path to the account's JSON key. */
    keyPath: string;
    /** The environment variable that holds the path, for the message about a wrong key. */
    variable: string;
    /** What its access tokens may do, and nothing else. */
    scope: string;
    tokenUrl: string;
    /** What its errors call the sign-in: "Google Play token exchange". */
    operation: string;
};

/**
 * Signs in to a Google API as a service account, and keeps the access token until shortly before
 * it ends. The constructor throws when the key can't be used, naming only the variable.
 */
export class GoogleServiceAccount {
    private readonly key: ReturnType<typeof loadServiceAccountKey>;
    private accessToken?: { value: string; expiresAt: number };

    constructor(
        private readonly options: GoogleServiceAccountOptions,
        private readonly clock: Clock
    ) {
        this.key = loadServiceAccountKey(options.keyPath, options.variable);
    }

    /** Throws when Google gives none, as `requestJson` does; no error holds a token or an answer. */
    async getAccessToken(): Promise<string> {
        const now = this.clock.now().getTime();
        if (this.accessToken && now + TOKEN_REFRESH_MARGIN_MS < this.accessToken.expiresAt) {
            return this.accessToken.value;
        }

        const { scope, tokenUrl, operation } = this.options;
        const issuedAt = Math.floor(now / MS_PER_SECOND);
        const { email, privateKey, keyId } = this.key;
        const header = jwtSegment({ alg: "RS256", typ: "JWT", kid: keyId });
        const claims = jwtSegment({
            iss: email,
            scope,
            aud: tokenUrl,
            iat: issuedAt,
            exp: issuedAt + SECONDS_PER_HOUR,
        });
        const message = `${header}.${claims}`;
        const signature = sign("RSA-SHA256", Buffer.from(message), privateKey).toString(
            "base64url"
        );
        const response = await requestJson(tokenUrl, operation, {
            method: "POST",
            body: new URLSearchParams({
                grant_type: JWT_BEARER_GRANT,
                assertion: `${message}.${signature}`,
            }),
        });

        const result = AccessTokenSchema.safeParse(response);
        if (!result.success) {
            throw new Error(`${operation} returned an invalid token`);
        }
        const { access_token: value, expires_in: expiresIn } = result.data;
        this.accessToken = { value, expiresAt: now + expiresIn * MS_PER_SECOND };
        return value;
    }

    /** Drops an access token that Google refused, unless a newer one took its place already. */
    forgetAccessToken(refused: string): void {
        if (this.accessToken?.value === refused) {
            this.accessToken = undefined;
        }
    }
}

function loadServiceAccountKey(path: string, variable: string) {
    try {
        const key = ServiceAccountKeySchema.parse(JSON.parse(readFileSync(path, "utf8")));
        const privateKey = createPrivateKey(key.private_key);
        if (privateKey.asymmetricKeyType !== "rsa") {
            throw new Error("expected an RSA key");
        }
        return { email: key.client_email, privateKey, keyId: key.private_key_id };
    } catch {
        throw new Error(`${variable} must point to a valid service-account JSON key`);
    }
}

function jwtSegment(value: object): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
}
