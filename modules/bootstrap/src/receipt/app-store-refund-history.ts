import { createPrivateKey, type KeyObject, type X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";

import {
    MS_PER_DAY,
    MS_PER_HOUR,
    MS_PER_SECOND,
    type Clock,
    type ReversedVoid,
    type VoidedReceipt,
} from "@4x-engine/core";
import { SignJWT } from "jose";
import { z } from "zod";

import {
    APPLE_PRODUCTION,
    APPLE_SANDBOX,
    AppleTime,
    TransactionId,
} from "./app-store-transaction.js";
import { verifyAppleSignedData } from "./apple-signed-data.js";
import { requestJson } from "./store-http.js";

const HISTORY_PATH = "inApps/v1/notifications/history";
const OPERATION = "App Store notification history";

/** Where Apple answers for each environment, and how many days back its history goes there. */
const ENVIRONMENTS = {
    [APPLE_PRODUCTION]: { baseUrl: "https://api.storekit.apple.com/", historyDays: 180 },
    [APPLE_SANDBOX]: { baseUrl: "https://api.storekit-sandbox.apple.com/", historyDays: 30 },
};

type AppleEnvironment = keyof typeof ENVIRONMENTS;

/**
 * How long before the cursor each question starts. Apple doesn't say how soon a notification is in
 * the history, only that it goes on sending one for 157 hours. A week covers that and any
 * difference between the clocks.
 */
const OVERLAP_MS = 7 * MS_PER_DAY;

/** How far inside Apple's history a question starts, or a clock that is behind would be refused. */
const HISTORY_MARGIN_MS = MS_PER_HOUR;

const TOKEN_AUDIENCE = "appstoreconnect-v1";
const TOKEN_ALGORITHM = "ES256";
/** As in Apple's example. It takes 60 at most. */
const TOKEN_LIFETIME_SECONDS = 20 * 60;
/** Node's name for P-256, the curve of ES256. */
const TOKEN_CURVE = "prime256v1";

/** The key of App Store Connect that may ask the App Store Server API. */
export type AppStoreApiConfig = {
    issuerId: string;
    keyId: string;
    privateKeyPath: string;
    /** For tests: where to ask instead of Apple's servers. */
    baseUrls?: Record<AppleEnvironment, string>;
};

const HistoryPageSchema = z.object({
    notificationHistory: z.array(z.object({ signedPayload: z.string() })).optional(),
    hasMore: z.boolean(),
    paginationToken: z.string().min(1).nullish(),
});
const NotificationSchema = z.object({
    notificationType: z.string(),
    signedDate: AppleTime,
});
const RefundNotificationSchema = z.object({
    data: z.object({ signedTransactionInfo: z.string() }),
});
/** What a refund needs of Apple's JWSTransactionDecodedPayload. */
const RefundedTransactionSchema = z.object({
    transactionId: TransactionId,
    bundleId: z.string(),
    type: z.string(),
    environment: z.string(),
    revocationDate: AppleTime.optional(),
});

/** The latest notification of one type about a transaction. */
type Notice = { signedAt: Date; revokedAt?: Date };

/**
 * The refunds of an app's consumables, from the notifications that Apple keeps for the app: its
 * App Store Server API, "Get Notification History".
 */
export class AppStoreRefundHistory {
    private readonly privateKey: KeyObject;

    /** Throws when the private key can't be read or isn't one of App Store Connect's. */
    constructor(
        private readonly bundleId: string,
        private readonly config: AppStoreApiConfig,
        private readonly root: X509Certificate,
        private readonly clock: Clock
    ) {
        this.privateKey = loadPrivateKey(config.privateKeyPath);
    }

    /**
     * Every refund that Apple told of from a week before `since` until now, or in its whole
     * history from null. A refund that it reversed later is listed as that.
     *
     * Reads all pages or throws, as it does for a notification that isn't signed by Apple or
     * can't be read, so nothing is passed over. No error holds the key, a token or an answer.
     */
    async list(
        environment: AppleEnvironment,
        since: Date | null
    ): Promise<Array<VoidedReceipt | ReversedVoid>> {
        // In this order: a refund that is reversed in between is found reversed.
        const refunds = await this.latestNotices(environment, "REFUND", since);
        const reversals = await this.latestNotices(environment, "REFUND_REVERSED", since);

        const voids: Array<VoidedReceipt | ReversedVoid> = [];
        for (const [transactionId, { signedAt, revokedAt }] of refunds) {
            const reversal = reversals.get(transactionId);
            if (!reversal || reversal.signedAt <= signedAt) {
                reversals.delete(transactionId);
                voids.push({ transactionId, voidedAt: revokedAt ?? signedAt });
            }
        }
        for (const [transactionId, { signedAt }] of reversals) {
            voids.push({ transactionId, reversedAt: signedAt });
        }
        return voids;
    }

    /** By transaction id, for the app's consumables in the environment. */
    private async latestNotices(
        environment: AppleEnvironment,
        notificationType: string,
        since: Date | null
    ): Promise<Map<string, Notice>> {
        const now = this.clock.now().getTime();
        const historyMs = ENVIRONMENTS[environment].historyDays * MS_PER_DAY;
        const oldest = now - historyMs + HISTORY_MARGIN_MS;
        const query = {
            startDate: Math.max(oldest, since ? since.getTime() - OVERLAP_MS : oldest),
            endDate: now,
            notificationType,
        };

        const latest = new Map<string, Notice>();
        for await (const signedPayload of this.signedPayloads(environment, query)) {
            const notice = await this.readNotice(signedPayload, environment, notificationType);
            if (!notice) {
                continue;
            }
            const known = latest.get(notice.transactionId);
            if (!known || known.signedAt < notice.signedAt) {
                latest.set(notice.transactionId, notice);
            }
        }
        return latest;
    }

    /** The notifications of all pages. Throws for a page that isn't one, or doesn't lead on. */
    private async *signedPayloads(
        environment: AppleEnvironment,
        query: { startDate: number; endDate: number; notificationType: string }
    ): AsyncGenerator<string> {
        const baseUrl = this.config.baseUrls?.[environment] ?? ENVIRONMENTS[environment].baseUrl;
        const url = new URL(HISTORY_PATH, baseUrl);
        const seenTokens = new Set<string>();
        while (true) {
            const answer = await requestJson(url, OPERATION, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${await this.createToken()}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(query),
            });
            const page = HistoryPageSchema.safeParse(answer);
            if (!page.success) {
                throw new Error(`${OPERATION} returned an invalid page`);
            }
            for (const { signedPayload } of page.data.notificationHistory ?? []) {
                yield signedPayload;
            }

            const { hasMore, paginationToken } = page.data;
            if (!hasMore) {
                return;
            }
            if (!paginationToken || seenTokens.has(paginationToken)) {
                throw new Error(`${OPERATION} broke off between two pages`);
            }
            seenTokens.add(paginationToken);
            url.searchParams.set("paginationToken", paginationToken);
        }
    }

    /** Null for what is no notification of this type about a consumable of the app. */
    private async readNotice(
        signedPayload: string,
        environment: AppleEnvironment,
        notificationType: string
    ): Promise<(Notice & { transactionId: string }) | null> {
        const payload = await verifyAppleSignedData(signedPayload, this.root);
        const notification = parseNotice(NotificationSchema, payload);
        if (notification.notificationType !== notificationType) {
            return null;
        }

        const { data } = parseNotice(RefundNotificationSchema, payload);
        const transaction = parseNotice(
            RefundedTransactionSchema,
            await verifyAppleSignedData(data.signedTransactionInfo, this.root)
        );
        if (
            transaction.bundleId !== this.bundleId ||
            transaction.environment !== environment ||
            transaction.type !== "Consumable"
        ) {
            return null;
        }

        return {
            transactionId: transaction.transactionId,
            signedAt: notification.signedDate,
            revokedAt: transaction.revocationDate,
        };
    }

    /** A new one for each request, as Apple asks. */
    private createToken(): Promise<string> {
        const issuedAt = Math.floor(this.clock.now().getTime() / MS_PER_SECOND);

        return new SignJWT({ bid: this.bundleId })
            .setProtectedHeader({ alg: TOKEN_ALGORITHM, kid: this.config.keyId, typ: "JWT" })
            .setIssuer(this.config.issuerId)
            .setIssuedAt(issuedAt)
            .setExpirationTime(issuedAt + TOKEN_LIFETIME_SECONDS)
            .setAudience(TOKEN_AUDIENCE)
            .sign(this.privateKey);
    }
}

/** The error repeats nothing of the notification. */
function parseNotice<T>(schema: z.ZodType<T>, payload: unknown): T {
    const result = schema.safeParse(payload);
    if (!result.success) {
        throw new Error(`${OPERATION} returned an invalid notification`);
    }

    return result.data;
}

function loadPrivateKey(path: string): KeyObject {
    try {
        const key = createPrivateKey(readFileSync(path));
        if (key.asymmetricKeyDetails?.namedCurve !== TOKEN_CURVE) {
            throw new Error("expected a P-256 key");
        }
        return key;
    } catch {
        throw new Error(
            "APP_STORE_PRIVATE_KEY must be the path of a private key (.p8) from App Store Connect"
        );
    }
}
