import { isDeepStrictEqual } from "node:util";

/** The writes that turn a base's saved rows into its current ones; all empty when nothing changed. */
export type RowChanges<Row> = {
    inserted: Array<Row>;
    updated: Array<Row>;
    removedIds: Array<string>;
};

/**
 * Compares a base's rows as read from the database with the ones it should have now, by id. A
 * doubtful case, such as a key that is undefined on one side and missing on the other, counts as
 * changed: that costs a write, while a change taken for none would lose it.
 */
export function rowChanges<Row extends { id: string }>(
    saved: ReadonlyArray<Row>,
    current: ReadonlyArray<Row>
): RowChanges<Row> {
    const savedById = new Map(saved.map((row) => [row.id, row]));
    const currentIds = new Set(current.map((row) => row.id));

    return {
        inserted: current.filter((row) => !savedById.has(row.id)),
        updated: current.filter((row) => {
            const before = savedById.get(row.id);
            return before !== undefined && !isDeepStrictEqual(before, row);
        }),
        removedIds: saved.flatMap((row) => (currentIds.has(row.id) ? [] : [row.id])),
    };
}
