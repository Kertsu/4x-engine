import type { X509Certificate } from "node:crypto";

import { ReceiptErrors, type ReceiptProvider, type VerifiedReceipt } from "@4x-engine/core";
import { z } from "zod";

import { isProduction } from "../config/environment.js";
import { loadAppleRootCertificate } from "./apple-root-certificate.js";
import { verifyAppleSignedData } from "./apple-signed-data.js";

export type AppStoreConfig = {
    /** The app's bundle id, exactly as Apple writes it. */
    bundleId: string;
    /** Whether purchases of Apple's sandbox, which nobody pays for, are granted too. */
    sandbox: boolean;
    /**
     * For tests: trusts purchases signed under this root instead of Apple's. No environment
     * variable sets it, and the provider refuses it with NODE_ENV=production.
     */
    testRoot?: X509Certificate;
};

const AppStoreReceiptSchema = z.strictObject({ signedTransaction: z.string().min(1) });

/** StoreKit's `Transaction.id` is a UInt64, which has at most 20 digits. */
const TransactionId = z.string().regex(/^\d{1,20}$/u);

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
        revocationDate: z
            .int()
            .transform((millis) => new Date(millis))
            .pipe(z.date())
            .optional(),
    })
    // Apple gives both the same value but for a restored purchase, which nobody paid for again, or
    // a subscription's renewal. A consumable has neither.
    .refine(({ transactionId, originalTransactionId }) => transactionId === originalTransactionId);

/** Purchases of consumables in the App Store, from StoreKit 2's signed transactions, offline. */
export class AppStoreReceiptProvider implements ReceiptProvider {
    private readonly root: X509Certificate;

    /** Throws when Apple's root certificate is missing, and for a test's root in production. */
    constructor(private readonly config: AppStoreConfig) {
        if (config.testRoot && isProduction()) {
            throw new Error("a test's root certificate must not be trusted in production");
        }
        this.root = config.testRoot ?? loadAppleRootCertificate();
    }

    /** Null: it can't ask Apple for refunds, so none are covered. */
    async listVoided(): Promise<null> {
        return null;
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
        if (name === "Production") {
            return "production";
        }
        if (name === "Sandbox" && this.config.sandbox) {
            return "sandbox";
        }
        throw ReceiptErrors.INVALID_RECEIPT("purchases of this App Store environment are off");
    }
}
