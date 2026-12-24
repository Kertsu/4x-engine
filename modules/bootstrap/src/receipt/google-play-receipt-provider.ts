import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import {
    MS_PER_HOUR,
    MS_PER_SECOND,
    ReceiptErrors,
    SECONDS_PER_DAY,
    SECONDS_PER_HOUR,
    type Clock,
    type ReceiptProvider,
    type VerifiedReceipt,
    type VoidedReceipt,
} from "@4x-engine/core";
import { z } from "zod";

import { requestJson, StoreHttpError } from "./store-http.js";

const GOOGLE_PLAY_ENDPOINTS = {
    publisherOrigin: "https://androidpublisher.googleapis.com",
    tokenUrl: "https://oauth2.googleapis.com/token",
};
const ANDROID_PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const PURCHASED = 0;
/** The `purchaseType` of a purchase by a license tester, who doesn't pay. */
const TEST_PURCHASE = 0;
const VOID_HISTORY_MS = 30 * SECONDS_PER_DAY * MS_PER_SECOND;
/**
 * How long before the cursor each question starts. The cursor is the time of the server that asked,
 * whose clock may be ahead of Play's: what Play saw in those seconds lies before it. An hour covers
 * any difference between the clocks.
 */
const OVERLAP_MS = MS_PER_HOUR;
const TOKEN_REFRESH_MARGIN_MS = 30 * MS_PER_SECOND;

export type GooglePlayConfig = {
    packageName: string;
    serviceAccountKeyPath: string;
    endpoints?: typeof GOOGLE_PLAY_ENDPOINTS;
};

const PathSegment = z
    .string()
    .min(1)
    .refine((value) => value !== "." && value !== ".." && !/\p{Surrogate}/u.test(value));
const GooglePlayReceiptSchema = z.strictObject({
    productId: PathSegment,
    purchaseToken: PathSegment,
});
const ProductPurchaseSchema = z.object({
    orderId: z.string().min(1),
    purchaseState: z.literal(PURCHASED),
    productId: z.string().min(1).optional(),
    obfuscatedExternalAccountId: z.string().optional(),
    quantity: z.literal(1).optional(),
    /** Absent for an ordinary purchase. Whatever else it is, the purchase counts as paid. */
    purchaseType: z.unknown().optional(),
});
const VoidedPurchasesPageSchema = z.object({
    voidedPurchases: z
        .array(
            z.object({
                orderId: z.string().min(1),
                voidedTimeMillis: z
                    .string()
                    .regex(/^\d+$/u)
                    .transform((millis) => new Date(Number(millis)))
                    .pipe(z.date()),
            })
        )
        .optional(),
    tokenPagination: z.object({ nextPageToken: z.string().nullish() }).optional(),
});
const ServiceAccountKeySchema = z.object({
    client_email: z.email(),
    private_key: z.string().min(1),
    private_key_id: z.string().min(1).optional(),
});
const AccessTokenSchema = z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive(),
});

export class GooglePlayReceiptProvider implements ReceiptProvider {
    private readonly purchasesUrl: string;
    private readonly tokenUrl: string;
    private readonly serviceAccount: ReturnType<typeof loadServiceAccountKey>;
    private accessToken?: { value: string; expiresAt: number };

    constructor(
        { packageName, serviceAccountKeyPath, endpoints = GOOGLE_PLAY_ENDPOINTS }: GooglePlayConfig,
        private readonly clock: Clock
    ) {
        this.serviceAccount = loadServiceAccountKey(serviceAccountKeyPath);
        this.tokenUrl = endpoints.tokenUrl;
        this.purchasesUrl = new URL(
            `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases`,
            endpoints.publisherOrigin
        ).href;
    }

    /**
     * Every void that Play saw from an hour before `since` until now, or in its whole history.
     * Returns every page, or throws on a failed or invalid poll so its cursor is not advanced.
     */
    async listVoided(since: Date | null): Promise<Array<VoidedReceipt>> {
        const url = new URL(`${this.purchasesUrl}/voidedpurchases`);
        const oldestAvailable = this.clock.now().getTime() - VOID_HISTORY_MS;
        const startTime = since && since.getTime() - OVERLAP_MS;
        if (startTime !== null && startTime > oldestAvailable) {
            url.searchParams.set("startTime", String(startTime));
        }

        const voids: Array<VoidedReceipt> = [];
        const seenPageTokens = new Set<string>();
        while (true) {
            const response = await this.getPublisherJson(
                url,
                "Google Play voided purchases",
                await this.getAccessToken()
            );
            const page = VoidedPurchasesPageSchema.safeParse(response);
            if (!page.success) {
                throw new Error("Google Play returned an invalid voided purchases page");
            }
            for (const entry of page.data.voidedPurchases ?? []) {
                voids.push({ transactionId: entry.orderId, voidedAt: entry.voidedTimeMillis });
            }

            const next = page.data.tokenPagination?.nextPageToken;
            if (!next) {
                return voids;
            }
            if (seenPageTokens.has(next)) {
                throw new Error("Google Play repeated a voided purchases page token");
            }
            seenPageTokens.add(next);
            url.searchParams.delete("startTime");
            url.searchParams.set("token", next);
        }
    }

    /** Throws `INVALID_RECEIPT` for an invalid order and `RECEIPT_ACCOUNT_MISMATCH` for an absent or foreign binding. */
    async verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt> {
        const submission = GooglePlayReceiptSchema.safeParse(receipt);
        if (!submission.success) {
            throw ReceiptErrors.INVALID_RECEIPT("expected Google Play productId and purchaseToken");
        }
        const { productId, purchaseToken } = submission.data;
        const url = `${this.purchasesUrl}/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
        const accessToken = await this.getAccessToken();
        const response = await this.getPublisherJson(
            url,
            "Google Play purchase lookup",
            accessToken
        ).catch((error: unknown) => {
            if (error instanceof StoreHttpError && [400, 404, 410].includes(error.status)) {
                throw ReceiptErrors.INVALID_RECEIPT("Google Play rejected the purchase lookup");
            }
            throw error;
        });

        const result = ProductPurchaseSchema.safeParse(response);
        if (!result.success || (result.data.productId ?? productId) !== productId) {
            throw ReceiptErrors.INVALID_RECEIPT(
                "expected a completed Google Play order for this product"
            );
        }
        const purchase = result.data;
        if (purchase.obfuscatedExternalAccountId !== accountId) {
            throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
        }

        return {
            transactionId: purchase.orderId,
            productId: purchase.productId ?? productId,
            accountId: purchase.obfuscatedExternalAccountId,
            environment: purchase.purchaseType === TEST_PURCHASE ? "sandbox" : "production",
        };
    }

    private async getPublisherJson(url: URL | string, operation: string, accessToken: string) {
        try {
            return await requestJson(url, operation, {
                headers: { authorization: `Bearer ${accessToken}` },
            });
        } catch (error) {
            if (
                error instanceof StoreHttpError &&
                error.status === 401 &&
                this.accessToken?.value === accessToken
            ) {
                this.accessToken = undefined;
            }
            throw error;
        }
    }

    private async getAccessToken(): Promise<string> {
        const now = this.clock.now().getTime();
        if (this.accessToken && now + TOKEN_REFRESH_MARGIN_MS < this.accessToken.expiresAt) {
            return this.accessToken.value;
        }

        const issuedAt = Math.floor(now / MS_PER_SECOND);
        const { email, privateKey, keyId } = this.serviceAccount;
        const header = jwtSegment({ alg: "RS256", typ: "JWT", kid: keyId });
        const claims = jwtSegment({
            iss: email,
            scope: ANDROID_PUBLISHER_SCOPE,
            aud: this.tokenUrl,
            iat: issuedAt,
            exp: issuedAt + SECONDS_PER_HOUR,
        });
        const message = `${header}.${claims}`;
        const signature = sign("RSA-SHA256", Buffer.from(message), privateKey).toString(
            "base64url"
        );
        const response = await requestJson(this.tokenUrl, "Google Play token exchange", {
            method: "POST",
            body: new URLSearchParams({
                grant_type: JWT_BEARER_GRANT,
                assertion: `${message}.${signature}`,
            }),
        });

        const result = AccessTokenSchema.safeParse(response);
        if (!result.success) {
            throw new Error("Google Play token exchange returned an invalid token");
        }
        const { access_token: value, expires_in: expiresIn } = result.data;
        this.accessToken = { value, expiresAt: now + expiresIn * MS_PER_SECOND };
        return value;
    }
}

function loadServiceAccountKey(path: string) {
    try {
        const key = ServiceAccountKeySchema.parse(JSON.parse(readFileSync(path, "utf8")));
        const privateKey = createPrivateKey(key.private_key);
        if (privateKey.asymmetricKeyType !== "rsa") {
            throw new Error("expected an RSA key");
        }
        return { email: key.client_email, privateKey, keyId: key.private_key_id };
    } catch {
        throw new Error(
            "GOOGLE_PLAY_SERVICE_ACCOUNT_KEY must point to a valid service-account JSON key"
        );
    }
}

function jwtSegment(value: object): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
}
