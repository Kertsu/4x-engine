import type { GamePeriodKind, ProductEntry, PurchaseRequirements } from "@4x-engine/core";

type ProductView = Omit<
    ProductEntry,
    "requires" | "limit" | "limitResets" | "limitResetsAt" | "reservedUntil" | "availableFrom"
> & {
    requires: PurchaseRequirements | null;
    limit: number | null;
    limitResets: GamePeriodKind | null;
    limitResetsAt: string | null;
    reservedUntil: string | null;
    availableFrom: string | null;
};

export type ProductCatalogView = { products: Array<ProductView> };

/** A base's reservation of a product, until when it holds the slot. */
export type ReservationView = { productId: string; reservedUntil: string };

export function toProductCatalogView(entries: Array<ProductEntry>): ProductCatalogView {
    return {
        products: entries.map((entry) => ({
            ...entry,
            requires: entry.requires ?? null,
            limit: entry.limit ?? null,
            limitResets: entry.limitResets ?? null,
            limitResetsAt: entry.limitResetsAt?.toISOString() ?? null,
            reservedUntil: entry.reservedUntil?.toISOString() ?? null,
            availableFrom: entry.availableFrom?.toISOString() ?? null,
        })),
    };
}
