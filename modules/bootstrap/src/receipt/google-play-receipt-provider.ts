import {
    MS_PER_HOUR,
    MS_PER_SECOND,
    ReceiptErrors,
    SECONDS_PER_DAY,
    type Clock,
    type ReceiptProvider,
    type VerifiedReceipt,
    type VoidedReceipt,
} from "@4x-engine/core";
import { z } from "zod";

import { GOOGLE_TOKEN_URL, GoogleServiceAccount } from "../google/google-service-account.js";
import { requestJson, StoreHttpError } from "./store-http.js";

const GOOGLE_PLAY_ENDPOINTS = {
    publisherOrigin: "https://androidpublisher.googleapis.com",
    tokenUrl: GOOGLE_TOKEN_URL,
};
const ANDROID_PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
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

export class GooglePlayReceiptProvider implements ReceiptProvider {
    private readonly purchasesUrl: string;
    private readonly serviceAccount: GoogleServiceAccount;

    constructor(
        { packageName, serviceAccountKeyPath, endpoints = GOOGLE_PLAY_ENDPOINTS }: GooglePlayConfig,
        private readonly clock: Clock
    ) {
        this.serviceAccount = new GoogleServiceAccount(
            {
                keyPath: serviceAccountKeyPath,
                variable: "GOOGLE_PLAY_SERVICE_ACCOUNT_KEY",
                scope: ANDROID_PUBLISHER_SCOPE,
                tokenUrl: endpoints.tokenUrl,
                operation: "Google Play token exchange",
            },
            clock
        );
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
                await this.serviceAccount.getAccessToken()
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
        const accessToken = await this.serviceAccount.getAccessToken();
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
            if (error instanceof StoreHttpError && error.status === 401) {
                this.serviceAccount.forgetAccessToken(accessToken);
            }
            throw error;
        }
    }
}
