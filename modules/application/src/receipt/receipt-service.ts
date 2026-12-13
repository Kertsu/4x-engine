import {
    getProduct,
    grantReceipt,
    productsOf,
    ReceiptErrors,
    type Clock,
    type ContentPack,
    type Receipt,
    type ReceiptProvider,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toProductCatalogView, type ProductCatalogView } from "./product-view.js";
import { toReceiptView, type ReceiptView } from "./receipt-view.js";

type ReceiptSubmission = { provider: string; receipt: unknown };

export class ReceiptService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly providers: ReadonlyMap<string, ReceiptProvider>
    ) {}

    /** Lists advisory product statuses. Throws `NOT_FOUND` for an unowned colony. */
    getProducts(accountId: string, colonyId: string): Promise<ProductCatalogView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findById(colonyId),
                accountId
            );
            const settled = this.pack.products.some(({ requires }) => requires !== undefined)
                ? await settleColony(this.pack, repositories, colony, this.clock.now())
                : colony;
            const limitedIds = this.pack.products
                .filter(({ limit }) => limit !== undefined)
                .map(({ id }) => id);
            const grants = await repositories.receipts.countGrantedByProduct(colonyId, limitedIds);

            return toProductCatalogView(productsOf(this.pack, settled, grants));
        });
    }

    /**
     * Returns the original grant for a verified replay. The colony lock serialises retries;
     * a conflicting insert after the lookup can only have claimed the receipt for another colony.
     * Throws `NOT_FOUND` for a colony the caller doesn't own, `UNKNOWN_RECEIPT_PROVIDER` when
     * unavailable, `INVALID_RECEIPT` when verification fails, `RECEIPT_ACCOUNT_MISMATCH` for a
     * foreign binding or grant, `RECEIPT_VOIDED` for a purchase voided before it was granted,
     * and `UNKNOWN_PRODUCT` for a new grant not configured in the pack.
     */
    async grant(
        accountId: string,
        colonyId: string,
        { provider, receipt }: ReceiptSubmission
    ): Promise<ReceiptView> {
        const verifier = this.providers.get(provider);
        if (!verifier) {
            throw ReceiptErrors.UNKNOWN_RECEIPT_PROVIDER(
                `receipt provider "${provider}" is not enabled`
            );
        }
        const purchase = await verifier.verify(receipt, accountId);
        if (purchase.accountId !== accountId) {
            throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
        }

        const key = { provider, transactionId: purchase.transactionId };
        const saved = await this.unitOfWork.run(async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const existing = await repositories.receipts.find(key);
            if (existing) {
                if (existing.accountId !== accountId || existing.colonyId !== colonyId) {
                    throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
                }
                return existing;
            }
            if (await repositories.receipts.hasUnmatchedVoid(key)) {
                throw ReceiptErrors.RECEIPT_VOIDED();
            }

            const product = getProduct(this.pack, purchase.productId);
            const now = this.clock.now();
            const settled = await settleColony(this.pack, repositories, colony, now);
            const result = grantReceipt(this.pack, settled, product, provider, now);
            const record: Receipt = {
                ...key,
                ...result.grant,
                status: "granted",
                accountId,
                colonyId,
                productId: product.id,
                grantedAt: now,
                voidedAt: null,
                unrecoveredItems: {},
            };

            if (!(await repositories.receipts.insertIfNew(record))) {
                throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
            }
            await repositories.colonies.update(result.colony);

            return record;
        });

        return toReceiptView(saved);
    }
}
