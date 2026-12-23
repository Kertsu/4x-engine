import type { X509Certificate } from "node:crypto";

import {
    ReceiptErrors,
    type Clock,
    type ReceiptProvider,
    type ReversedVoid,
    type VerifiedReceipt,
    type VoidedReceipt,
} from "@4x-engine/core";
import { z } from "zod";

import { isProduction } from "../config/environment.js";
import { AppStoreRefundHistory, type AppStoreApiConfig } from "./app-store-refund-history.js";
import {
    APPLE_PRODUCTION,
    APPLE_SANDBOX,
    AppleTime,
    TransactionId,
} from "./app-store-transaction.js";
import { loadAppleRootCertificate } from "./apple-root-certificate.js";
import { verifyAppleSignedData } from "./apple-signed-data.js";

export type AppStoreConfig = {
    /** The app's bundle id, exactly as Apple writes it. */
    bundleId: string;
    /** Whether purchases of Apple's sandbox, which nobody pays for, are granted too. */
    sandbox: boolean;
    /** Turns asking Apple for refunds on. */
    api?: AppStoreApiConfig;
    /**
     * For tests: trusts purchases signed under this root instead of Apple's. No environment
     * variable sets it, and the provider refuses it with NODE_ENV=production.
     */
    testRoot?: X509Certificate;
};

const AppStoreReceiptSchema = z.strictObject({ signedTransaction: z.string().min(1) });

/** What decides about a purchase, of Apple's JWSTransactionDecodedPayload. */
const TransactionSchema = z
    .object({
        transactionId: TransactionId,
        originalTransactionId: TransactionId,
        bundleId: z.string(),
        productId: z.string().min(1),
        type: z.literal("Consumable"),
        quantity: z.literal(1).optional(),
        appAccountToken: z.string().optional(),
        environment: z.string(),
        revocationDate: AppleTime.optional(),
    })
    // Apple gives both the same value but for a restored purchase, which nobody paid for again, or
    // a subscription's renewal. A consumable has neither.
    .refine(({ transactionId, originalTransactionId }) => transactionId === originalTransactionId);

/**
 * Purchases of consumables in the App Store: from StoreKit 2's signed transactions, offline, and
 * their refunds from Apple's servers when `api` is set.
 */
export class AppStoreReceiptProvider implements ReceiptProvider {
    private readonly root: X509Certificate;
    private readonly refunds?: AppStoreRefundHistory;
    /** Only with the sandbox on: while it is off, its refunds aren't even asked for. */
    readonly listSandboxVoided?: ReceiptProvider["listVoided"];

    /**
     * Throws when Apple's root certificate is missing or the API's private key can't be read, and
     * for a test's root in production.
     */
    constructor(
        private readonly config: AppStoreConfig,
        clock: Clock
    ) {
        if (config.testRoot && isProduction()) {
            throw new Error("a test's root certificate must not be trusted in production");
        }
        this.root = config.testRoot ?? loadAppleRootCertificate();
        if (config.api) {
            const refunds = new AppStoreRefundHistory(
                config.bundleId,
                config.api,
                this.root,
                clock
            );
            this.refunds = refunds;
            if (config.sandbox) {
                this.listSandboxVoided = (since) => refunds.list(APPLE_SANDBOX, since);
            }
        }
    }

    /**
     * What Apple refunded of paid purchases, all of it or an error (see AppStoreRefundHistory).
     * Null without `api`: it can't ask Apple then, so none are covered.
     */
    async listVoided(since: Date | null): Promise<Array<VoidedReceipt | ReversedVoid> | null> {
        return this.refunds?.list(APPLE_PRODUCTION, since) ?? null;
    }

    /**
     * Throws `INVALID_RECEIPT` for anything but one consumable of this app bought in an
     * environment that counts, signed by Apple, and `RECEIPT_ACCOUNT_MISMATCH` for an absent or
     * foreign binding. No message repeats any of the receipt.
     */
    async verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt> {
        const submission = AppStoreReceiptSchema.safeParse(receipt);
        if (!submission.success) {
            throw ReceiptErrors.INVALID_RECEIPT("expected an App Store signedTransaction");
        }

        const payload = await verifyAppleSignedData(
            submission.data.signedTransaction,
            this.root
        ).catch(() => {
            throw ReceiptErrors.INVALID_RECEIPT("the transaction isn't signed by the App Store");
        });
        const result = TransactionSchema.safeParse(payload);
        if (!result.success || result.data.bundleId !== this.config.bundleId) {
            throw ReceiptErrors.INVALID_RECEIPT(
                "expected a purchase of one consumable of this app"
            );
        }
        const transaction = result.data;
        const environment = this.environmentOf(transaction.environment);
        // Swift writes a UUID in capitals, the engine in small letters.
        if (transaction.appAccountToken?.toLowerCase() !== accountId.toLowerCase()) {
            throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
        }

        return {
            transactionId: transaction.transactionId,
            productId: transaction.productId,
            accountId,
            environment,
            voidedAt: transaction.revocationDate,
        };
    }

    /**
     * Apple's name for the environment as the ledger's. Throws `INVALID_RECEIPT` for the sandbox
     * while it is off, and always for others, such as `Xcode` and `LocalTesting`, whose purchases
     * a developer's own machine makes up.
     */
    private environmentOf(name: string): VerifiedReceipt["environment"] {
        if (name === APPLE_PRODUCTION) {
            return "production";
        }
        if (name === APPLE_SANDBOX && this.config.sandbox) {
            return "sandbox";
        }
        throw ReceiptErrors.INVALID_RECEIPT("purchases of this App Store environment are off");
    }
}
