import { canonicalJson } from "@4x-engine/persistence";

import { isRecord } from "../content/kind-entries.js";

/** One field that differs. `before` is missing for a field that was added, `after` for one removed. */
export type FieldChange = { path: string; before?: unknown; after?: unknown };

type Entry = Record<string, unknown> & { id: string };

/**
 * Every field that differs between two JSON values, by its path from `path` on, such as
 * `buildings.hall.levels[9].cost.food`. Entries of a list that all have an id are compared by it,
 * others by their place. Empty exactly when both values are the same to a pack's hash.
 */
export function fieldChanges(path: string, before: unknown, after: unknown): Array<FieldChange> {
    if (before === undefined || after === undefined) {
        return before === after ? [] : [change(path, before, after)];
    }
    if (canonicalJson(before) === canonicalJson(after)) {
        return [];
    }

    if (isRecord(before) && isRecord(after)) {
        const fields = new Set([...Object.keys(before), ...Object.keys(after)]);

        return [...fields].flatMap((field) =>
            fieldChanges(`${path}.${field}`, own(before, field), own(after, field))
        );
    }
    if (Array.isArray(before) && Array.isArray(after)) {
        return isEntryList(before) && isEntryList(after)
            ? entryChanges(path, before, after)
            : placeChanges(path, before, after);
    }

    return [change(path, before, after)];
}

/** The order of the entries both lists have, as one change, when it differs. */
export function orderChange(
    path: string,
    before: ReadonlyArray<string>,
    after: ReadonlyArray<string>
): Array<FieldChange> {
    const [was, is] = [
        before.filter((id) => after.includes(id)),
        after.filter((id) => before.includes(id)),
    ];

    return was.every((id, index) => id === is[index]) ? [] : [change(`${path} (order)`, was, is)];
}

function entryChanges(
    path: string,
    before: ReadonlyArray<Entry>,
    after: ReadonlyArray<Entry>
): Array<FieldChange> {
    const [old, current] = [byId(before), byId(after)];
    const ids = new Set([...old.keys(), ...current.keys()]);

    return [
        ...[...ids].flatMap((id) => fieldChanges(`${path}.${id}`, old.get(id), current.get(id))),
        ...orderChange(path, [...old.keys()], [...current.keys()]),
    ];
}

function placeChanges(
    path: string,
    before: ReadonlyArray<unknown>,
    after: ReadonlyArray<unknown>
): Array<FieldChange> {
    return Array.from({ length: Math.max(before.length, after.length) }, (_, index) =>
        fieldChanges(`${path}[${index}]`, before[index], after[index])
    ).flat();
}

/** Leaves the missing side out, so that a report in JSON tells it from a null in the pack. */
function change(path: string, before: unknown, after: unknown): FieldChange {
    return {
        path,
        ...(before !== undefined && { before }),
        ...(after !== undefined && { after }),
    };
}

/** Also right for a field such as `constructor`, which every object seems to have. */
function own(record: Record<string, unknown>, field: string): unknown {
    return Object.hasOwn(record, field) ? record[field] : undefined;
}

function byId(entries: ReadonlyArray<Entry>): Map<string, Entry> {
    return new Map(entries.map((entry) => [entry.id, entry]));
}

/** Lists that repeat an id are compared by place, or one of the two entries would be missed. */
function isEntryList(list: ReadonlyArray<unknown>): list is ReadonlyArray<Entry> {
    const ids = list.map((entry) => (isRecord(entry) ? entry.id : undefined));

    return ids.every((id) => typeof id === "string") && new Set(ids).size === ids.length;
}
