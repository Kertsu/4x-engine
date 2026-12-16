import {
    addSeconds,
    getProduct,
    getReservableProduct,
    grantReceipt,
    productsOf,
    ReceiptErrors,
    requireReservable,
    reservationMatchSince,
    reservationSecondsOf,
    type Clock,
    type ContentPack,
    type Receipt,
    type ReceiptProvider,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import {
    toProductCatalogView,
    type ProductCatalogView,
    type ReservationView,
} from "./product-view.js";
import { toReceiptView, type ReceiptView } from "./receipt-view.js";

type ReceiptSubmission = { provider: string; receipt: unknown };

export class ReceiptService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner,
        private readonly providers: ReadonlyMap<string, ReceiptProvider>
    ) {}

    /** Lists advisory product statuses. Throws `NOT_FOUND` for an unowned base. */
    getProducts(accountId: string, baseId: string): Promise<ProductCatalogView> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const settled = this.pack.products.some(({ requires }) => requires !== undefined)
                ? await settleBase(this.pack, repositories, base, now)
                : base;
            const limitedIds = this.pack.products
                .filter(({ limit }) => limit !== undefined)
                .map(({ id }) => id);
            const { receipts } = repositories;
            const grants = await receipts.countGrantedByProduct(baseId, limitedIds);
            const reservations =
                this.pack.products.length > 0 ? await receipts.reservationsOf(baseId) : [];

            return toProductCatalogView(productsOf(this.pack, settled, grants, reservations, now));
        });
    }

    /**
     * Holds one slot of the product for the base before the player pays, or refreshes the hold it
     * has. Gates are checked on the base settled after its lock, and so is the time. A repeat of
     * the action gets the first answer, even once that reservation has expired.
     *
     * Throws `NOT_FOUND` for a base the account doesn't own or a product the pack doesn't have,
     * and what core's requireReservable throws.
     */
    reserve(accountId: string, baseId: string, productId: string): Promise<ReservationView> {
        return this.commands.runReturning<ReservationView>(
            accountId,
            baseId,
            async (settled, now, { receipts }) => {
                const product = getReservableProduct(this.pack, productId);
                const granted = await receipts.countGrantedByProduct(baseId, [product.id]);
                requireReservable(this.pack, settled, product, granted.get(product.id) ?? 0);

                const reservation = await receipts.reserve({
                    baseId,
                    productId: product.id,
                    at: now,
                    expiresAt: addSeconds(now, reservationSecondsOf(product)),
                });
                return {
                    base: settled,
                    result: {
                        productId: product.id,
                        reservedUntil: reservation.expiresAt.toISOString(),
                    },
                };
            }
        );
    }

    /**
     * Returns the original grant for a verified replay. The base lock serialises retries;
     * a conflicting insert after the lookup can only have claimed the receipt for another base.
     * A new grant uses the base's reservation of the product if it was reserved in the last
     * RESERVATION_MATCH_MS by the server's clock, expired or not; without one it is granted anyway
     * and saved as `unreserved`. Gates are never checked: the player has paid.
     * Throws `NOT_FOUND` for a base the caller doesn't own, `UNKNOWN_RECEIPT_PROVIDER` when
     * unavailable, `INVALID_RECEIPT` when verification fails, `RECEIPT_ACCOUNT_MISMATCH` for a
     * foreign binding or grant, `RECEIPT_VOIDED` for a purchase voided before it was granted,
     * and `UNKNOWN_PRODUCT` for a new grant not configured in the pack.
     */
    async grant(
        accountId: string,
        baseId: string,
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
            const base = requireOwnedBase(
                await repositories.bases.findByIdForUpdate(baseId),
                accountId
            );
            const existing = await repositories.receipts.find(key);
            if (existing) {
                if (existing.accountId !== accountId || existing.baseId !== baseId) {
                    throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
                }
                return existing;
            }
            if (await repositories.receipts.hasUnmatchedVoid(key)) {
                throw ReceiptErrors.RECEIPT_VOIDED();
            }

            const product = getProduct(this.pack, purchase.productId);
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            const result = grantReceipt(this.pack, settled, product, provider, now);
            const reserved = await repositories.receipts.consumeReservation(
                baseId,
                product.id,
                reservationMatchSince(now)
            );
            const record: Receipt = {
                ...key,
                ...result.grant,
                status: "granted",
                accountId,
                baseId,
                productId: product.id,
                grantedAt: now,
                unreserved: !reserved,
                voidedAt: null,
                unrecoveredItems: {},
            };

            if (!(await repositories.receipts.insertIfNew(record))) {
                throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
            }
            await repositories.bases.update(result.base);

            return record;
        });

        return toReceiptView(saved);
    }
}
