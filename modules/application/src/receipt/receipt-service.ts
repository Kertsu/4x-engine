import {
    SessionRevoked,
    countedSince,
    getProduct,
    getReservableProduct,
    grantReceipt,
    productLimitWindow,
    productsOf,
    ReceiptErrors,
    requireReservable,
    reservationMatchSince,
    reserveProduct,
    type Clock,
    type ContentPack,
    type Product,
    type Receipt,
    type ReceiptProvider,
    type ReceiptRepository,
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

    /**
     * Lists advisory product statuses, each limit in its current period. Throws `NOT_FOUND` for an
     * unowned base.
     */
    getProducts(accountId: string, baseId: string): Promise<ProductCatalogView> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const settled = this.pack.products.some(({ requires }) => requires !== undefined)
                ? await settleBase(this.pack, repositories, base, now)
                : base;
            const { receipts } = repositories;
            const reservations =
                this.pack.products.length > 0 ? await receipts.reservationsOf(baseId) : [];
            const limited = this.pack.products.filter(({ limit }) => limit !== undefined);
            const lastCountedAt = await receipts.lastCountedAt(
                baseId,
                limited.filter(({ limitResets }) => limitResets).map(({ id }) => id)
            );
            const windows = new Map(
                this.pack.products.map((product) => [
                    product.id,
                    productLimitWindow(this.pack, product, now, {
                        reservations,
                        lastCountedAt: lastCountedAt.get(product.id) ?? null,
                    }),
                ])
            );
            const grants = await receipts.countGranted(
                baseId,
                limited.map(({ id }) => ({
                    productId: id,
                    since: countedSince(windows.get(id) ?? { at: now, period: null }),
                }))
            );

            return toProductCatalogView(
                productsOf(this.pack, settled, grants, reservations, windows, now)
            );
        });
    }

    /**
     * Holds one slot of the product for the base before the player pays, or refreshes the hold it
     * has in the current period of the product's limit (see reserveProduct). Gates are checked
     * on the base settled after its lock, and so is the time. A repeat of the action gets the
     * first answer, even once that reservation has expired.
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
                const reservations = await receipts.lockReservations(baseId, product.id);
                const window = productLimitWindow(this.pack, product, now, {
                    reservations,
                    lastCountedAt: await this.lastCountedAt(receipts, baseId, product),
                });
                const granted = await receipts.countGranted(baseId, [
                    { productId: product.id, since: countedSince(window) },
                ]);
                requireReservable(this.pack, settled, product, granted.get(product.id) ?? 0, now);

                const change = reserveProduct(product, baseId, reservations, window, now);
                await receipts.saveReservation(change);
                return {
                    base: settled,
                    result: {
                        productId: product.id,
                        reservedUntil: change.reservation.expiresAt.toISOString(),
                    },
                };
            }
        );
    }

    /**
     * Returns the original grant for a verified replay. The base lock serialises retries;
     * a conflicting insert after the lookup can only have claimed the receipt for another base.
     * A new grant uses the base's oldest reservation of the product that was reserved in the last
     * RESERVATION_MATCH_MS by the server's clock, expired or not, and counts for the period it was
     * first made in. Without one it is granted anyway, saved as `unreserved`, and counts for now.
     * Gates are never checked: the player has paid.
     * Throws `NOT_FOUND` for a base the caller doesn't own, `UNKNOWN_RECEIPT_PROVIDER` when
     * unavailable, `INVALID_RECEIPT` when verification fails, `RECEIPT_ACCOUNT_MISMATCH` for a
     * foreign binding or grant, `RECEIPT_VOIDED` for a purchase voided before it was granted, by
     * a refund the engine has seen or one the receipt itself names, `UNKNOWN_PRODUCT` for a new
     * grant not configured in the pack, and `SESSION_REVOKED` (`deletion`) when the account was
     * deleted while the grant waited for the base, which saves nothing.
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
            // This route isn't an action (see PlayerActions.run): after the base's lock, a deletion
            // that held it has committed by now. The store refunds the payment.
            if (await repositories.accounts.isDeleted(accountId)) {
                throw new SessionRevoked("deletion");
            }
            const existing = await repositories.receipts.find(key);
            if (existing) {
                if (existing.accountId !== accountId || existing.baseId !== baseId) {
                    throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
                }
                return existing;
            }
            if (purchase.voidedAt || (await repositories.receipts.hasUnmatchedVoid(key))) {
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
            const countedAt =
                reserved?.firstReservedAt ??
                productLimitWindow(this.pack, product, now, {
                    reservations: [],
                    lastCountedAt: await this.lastCountedAt(repositories.receipts, baseId, product),
                }).at;
            const record: Receipt = {
                ...key,
                ...result.grant,
                status: "granted",
                environment: purchase.environment,
                accountId,
                baseId,
                productId: product.id,
                grantedAt: now,
                countedAt,
                unreserved: !reserved,
                voidedAt: null,
                unrecoveredItems: {},
                refundToldAt: null,
                reversedAt: null,
            };

            if (!(await repositories.receipts.insertIfNew(record))) {
                throw ReceiptErrors.RECEIPT_ACCOUNT_MISMATCH();
            }
            await repositories.bases.update(result.base);

            return record;
        });

        return toReceiptView(saved);
    }

    /** The latest `countedAt` of the base's grants of a product whose limit resets. */
    private async lastCountedAt(
        receipts: ReceiptRepository,
        baseId: string,
        product: Product
    ): Promise<Date | null> {
        if (!product.limitResets) {
            return null;
        }

        return (await receipts.lastCountedAt(baseId, [product.id])).get(product.id) ?? null;
    }
}
