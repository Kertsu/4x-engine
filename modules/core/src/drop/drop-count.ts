import type { ContentPack, DropGuarantee, DropTable } from "../content/content-pack.js";

/**
 * Whose rolls on a table count together: one item's, or with a `"shared"` count everything that
 * rolls on the table.
 */
export type DropRoller = { kind: "item"; id: string } | { kind: "shared" };

/**
 * How many rolls in a row on a table with a guarantee gave none of its entries, for one roller of
 * one base. Only counts above 0 are kept, so a base that never missed keeps none.
 */
export type DropCount = { drop: string; roller: DropRoller; count: number };

/** A count as players may see it, with the roll that will be guaranteed: 1 is the next one. */
export type ShownDropCount = DropCount & { guaranteedIn: number };

type Guaranteed = DropTable & { guarantee: DropGuarantee };

/**
 * Which roll from now is guaranteed: 1 when the next one is, also when a pack update lowered
 * `within` below the count. Never 0 or less.
 */
export function guaranteedIn(guarantee: DropGuarantee, misses: number): number {
    return Math.max(1, guarantee.within - misses);
}

/**
 * Whose count a roll of `roller` on `table` adds to: its own, or with a `"shared"` count the
 * table's.
 */
export function countingRoller(table: Guaranteed, roller: DropRoller): DropRoller {
    return table.guarantee.count === "shared" ? { kind: "shared" } : roller;
}

/**
 * The rolls in a row without one of the guarantee's entries that `roller` has on `table`.
 *
 * After a pack update switched the table between `"separate"` and `"shared"`, the counts of the
 * other kind still stand until the next roll, and they carry over in the player's favour: a shared
 * count is the highest one saved on the table, and an item's own count is the shared one until it
 * has its own.
 */
export function missesOf(
    counts: ReadonlyArray<DropCount>,
    table: Guaranteed,
    roller: DropRoller
): number {
    const counting = countingRoller(table, roller);
    const onTable = counts.filter(({ drop }) => drop === table.id);
    if (counting.kind === "shared") {
        return Math.max(0, ...onTable.map(({ count }) => count));
    }

    const own = onTable.find((counted) => sameRoller(counted.roller, counting));
    const shared = onTable.find((counted) => counted.roller.kind === "shared");
    return (own ?? shared)?.count ?? 0;
}

/**
 * `counts` after `roller` rolled on `table` and ended with `misses`. Counts of the other kind on
 * the table are folded in as missesOf reads them, so that they are used once: a shared count
 * replaces the items' counts, and an items' count replaces the shared one, which every other item
 * that rolls on the table takes over.
 */
export function withMisses(
    pack: ContentPack,
    counts: ReadonlyArray<DropCount>,
    table: Guaranteed,
    roller: DropRoller,
    misses: number
): Array<DropCount> {
    const counting = countingRoller(table, roller);
    const others = counts.filter(({ drop }) => drop !== table.id);
    const onTable = counts.filter(({ drop }) => drop === table.id);
    const kept: Array<DropCount> = [];

    if (counting.kind !== "shared") {
        const rollers = rollersOn(pack, table.id);
        const isOther = (candidate: DropRoller) => !sameRoller(candidate, counting);
        for (const other of rollers.filter(isOther)) {
            const count = missesOf(onTable, table, other);
            if (count > 0) {
                kept.push({ drop: table.id, roller: other, count });
            }
        }
        // Rollers that no longer roll on the table keep their counts, in case they come back.
        const gone = ({ roller: saved }: DropCount) =>
            saved.kind !== "shared" &&
            isOther(saved) &&
            !rollers.some((other) => sameRoller(other, saved));
        kept.push(...onTable.filter(gone));
    }
    if (misses > 0) {
        kept.push({ drop: table.id, roller: counting, count: misses });
    }

    return [...others, ...kept];
}

/** What rolls on a table: each item that rolls on it when used, in the pack's order. */
export function rollersOn(pack: ContentPack, dropId: string): Array<DropRoller> {
    return pack.items.flatMap(({ id, effect }) =>
        effect.type === "drop" && effect.drop === dropId ? [{ kind: "item" as const, id }] : []
    );
}

/**
 * A base's counts on every table that shows its chances and has a guarantee, also those still at
 * 0: one for a shared count, otherwise one for each item that rolls on the table. Tables that hide
 * their chances are left out, and so is a table nothing rolls on.
 */
export function shownDropCounts(
    pack: ContentPack,
    counts: ReadonlyArray<DropCount>
): Array<ShownDropCount> {
    return pack.drops.flatMap((table) => {
        if (!table.showOdds || !hasGuarantee(table)) {
            return [];
        }
        const rollers = rollersOn(pack, table.id);
        const shown =
            rollers.length > 0 && table.guarantee.count === "shared"
                ? [{ kind: "shared" as const }]
                : rollers;

        return shown.map((roller) => {
            const count = missesOf(counts, table, roller);
            return {
                drop: table.id,
                roller,
                count,
                guaranteedIn: guaranteedIn(table.guarantee, count),
            };
        });
    });
}

export function hasGuarantee(table: DropTable): table is Guaranteed {
    return table.guarantee !== undefined;
}

export function sameRoller(one: DropRoller, other: DropRoller): boolean {
    return one.kind === other.kind && rollerId(one) === rollerId(other);
}

/** The id of whatever rolls, or "" for a shared count. */
export function rollerId(roller: DropRoller): string {
    return roller.kind === "shared" ? "" : roller.id;
}
