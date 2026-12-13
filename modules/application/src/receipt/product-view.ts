import type { ProductEntry, PurchaseRequirements } from "@4x-engine/core";

type ProductView = Omit<ProductEntry, "requires" | "limit"> & {
    requires: PurchaseRequirements | null;
    limit: number | null;
};

export type ProductCatalogView = { products: ProductView[] };

export function toProductCatalogView(entries: ProductEntry[]): ProductCatalogView {
    return {
        products: entries.map((entry) => ({
            ...entry,
            requires: entry.requires ?? null,
            limit: entry.limit ?? null,
        })),
    };
}
