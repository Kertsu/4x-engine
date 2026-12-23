import {
    ReceiptErrors,
    type ReceiptProvider,
    type VerifiedReceipt,
    type VoidedReceipt,
} from "@4x-engine/core";
import { z } from "zod";

const FakeReceiptSchema = z.strictObject({
    transactionId: z.string().min(1),
    productId: z.string().min(1),
    accountId: z.uuid().optional(),
    environment: z.enum(["production", "sandbox"]).optional(),
});

/** Dev adapter for settled purchases described directly in JSON. */
export class FakeReceiptProvider implements ReceiptProvider {
    private readonly voids = new Map<string, VoidedReceipt>();

    void(transactionId: string, voidedAt: Date): void {
        if (!this.voids.has(transactionId)) {
            this.voids.set(transactionId, { transactionId, voidedAt });
        }
    }

    async listVoided(since: Date | null): Promise<Array<VoidedReceipt> | null> {
        return [...this.voids.values()].filter(
            (entry) => since === null || entry.voidedAt >= since
        );
    }

    /** Throws `INVALID_RECEIPT` for malformed fake data. An omitted binding uses the sender. A test purchase unless it says it was paid. */
    async verify(receipt: unknown, accountId: string): Promise<VerifiedReceipt> {
        const result = FakeReceiptSchema.safeParse(receipt);
        if (!result.success) {
            throw ReceiptErrors.INVALID_RECEIPT("invalid fake receipt");
        }

        return {
            ...result.data,
            accountId: result.data.accountId ?? accountId,
            environment: result.data.environment ?? "sandbox",
        };
    }
}
