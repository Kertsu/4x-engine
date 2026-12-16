import { sum } from "es-toolkit";

/** Quantities by id: resources by resource id, units by unit id, items by item id. */
export type Amounts = Record<string, number>;

export function total(amounts: Amounts): number {
    return sum(Object.values(amounts));
}

/** `times` × `amounts` added to `originalAmounts`, returned as a new record. */
export function addAmounts(originalAmounts: Amounts, amounts: Amounts, times = 1): Amounts {
    const result = { ...originalAmounts };

    for (const [id, count] of Object.entries(amounts)) {
        result[id] = (result[id] ?? 0) + count * times;
    }

    return result;
}

export function isEmpty(amounts: Amounts): boolean {
    return Object.keys(amounts).length === 0;
}
