import type { ProductEntry, PurchaseRequirements } from "@4x-engine/core";

type ProductView = Omit<ProductEntry, "requires" | "limit"> & {
    requires: PurchaseRequirements | null;
    limit: number | null;
};

export type ProductCatalogView = { products: Array<ProductView> };

export function toProductCatalogView(entries: Array<ProductEntry>): ProductCatalogView {
    return {
        products: entries.map((entry) => ({
            ...entry,
            requires: entry.requires ?? null,
            limit: entry.limit ?? null,
        })),
    };
}
