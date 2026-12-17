import type { Amounts, ShownDropCount } from "@4x-engine/core";

/**
 * A drop table as players may see it: each entry's reward and its chance per roll, in percent, and
 * its guarantee, if any, beside them.
 */
export type DropView = {
    drop: string;
    entries: Array<{
        entryId: string;
        reward: { resources: Amounts; items: Amounts };
        chance: number;
    }>;
    /** At least one of `entries` within `within` rolls in a row. */
    guarantee: { within: number; entries: Array<string> } | null;
};

/**
 * A base's rolls in a row on a table without one of its guarantee's entries: the item's own, or
 * with `itemId: null` the count that everything that rolls on the table shares. `guaranteedIn: 1`
 * means the next roll is guaranteed.
 */
export type DropCountView = {
    drop: string;
    itemId: string | null;
    count: number;
    guaranteedIn: number;
};

export function toDropCountView({
    drop,
    roller,
    count,
    guaranteedIn,
}: ShownDropCount): DropCountView {
    return { drop, itemId: roller.kind === "item" ? roller.id : null, count, guaranteedIn };
}
