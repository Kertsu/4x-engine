import { createPrivateKey, sign, type KeyObject } from "node:crypto";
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
    // Only pushes need it, so a blank one is no reason to refuse a key for Google Play.
    project_id: z.string().min(1).optional().catch(undefined),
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
 * it ends. The constructor throws when the key can't be used, naming the variable and what is
 * wrong, and nothing of the path or the file.
 */
export class GoogleServiceAccount {
    private readonly key: ReturnType<typeof loadServiceAccountKey>;
    private accessToken?: { value: string; expiresAt: number };
    private signingIn?: Promise<string>;

    constructor(
        private readonly options: GoogleServiceAccountOptions,
        private readonly clock: Clock
    ) {
        this.key = loadServiceAccountKey(options.keyPath, options.variable);
    }

    /** The project the key names, if any. */
    get projectId(): string | undefined {
        return this.key.projectId;
    }

    /**
     * One for all who ask meanwhile. Throws when Google gives none, as `requestJson` does; no error
     * holds a token or an answer.
     */
    async getAccessToken(): Promise<string> {
        const now = this.clock.now().getTime();
        if (this.accessToken && now + TOKEN_REFRESH_MARGIN_MS < this.accessToken.expiresAt) {
            return this.accessToken.value;
        }

        this.signingIn ??= this.signIn(now).finally(() => (this.signingIn = undefined));
        return this.signingIn;
    }

    private async signIn(now: number): Promise<string> {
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

/** Never puts the cause in its error: a parser's message may quote the file. */
function loadServiceAccountKey(path: string, variable: string) {
    const refuse = (problem: string) =>
        new Error(`${variable} must point to a valid service-account JSON key: ${problem}`);
    let text: string;
    try {
        text = readFileSync(path, "utf8");
    } catch {
        throw refuse("the file is missing or can't be read");
    }
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        throw refuse("the file isn't JSON");
    }
    const key = ServiceAccountKeySchema.safeParse(json);
    if (!key.success) {
        throw refuse("the file is another kind of key or settings");
    }
    const { client_email: email, private_key_id: keyId, project_id: projectId } = key.data;

    return { email, privateKey: rsaKey(key.data.private_key, refuse), keyId, projectId };
}

function rsaKey(pem: string, refuse: (problem: string) => Error): KeyObject {
    let key: KeyObject;
    try {
        key = createPrivateKey(pem);
    } catch {
        throw refuse("its private key can't be read");
    }
    if (key.asymmetricKeyType !== "rsa") {
        throw refuse("its private key isn't an RSA key");
    }

    return key;
}

function jwtSegment(value: object): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
}
