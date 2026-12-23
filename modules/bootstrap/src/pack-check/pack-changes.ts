import {
    FLOOR_PLATFORMS,
    kindOfFile,
    type FloorPlatform,
    type PackInfo,
    type PackVersion,
} from "@4x-engine/core";

import { definedEntries, isRecord, settingsOf } from "../content/kind-entries.js";
import type { KindSource, PackFiles } from "../content/pack-files.js";
import { fieldChanges, orderChange, type FieldChange } from "./field-changes.js";

/** What a patch does to one file of the pack. */
export type FileChanges = {
    file: string;
    /** Ids no file of the kind had before. */
    added: Array<string>;
    /** Ids no file of the kind has any more; `file` is where they were. */
    removed: Array<string>;
    /** Ids that were live and are retired now. */
    retired: Array<string>;
    /** Ids that were retired and are live again. */
    restored: Array<string>;
    /** Every other id whose entry differs, with what does; null when only ids are known. */
    changed: Array<{ id: string; fields: Array<FieldChange> }> | null;
    /** What differs outside the entries, such as the size of the map or the order of a list. */
    settings: Array<FieldChange> | null;
};

export type FloorChange = { platform: FloorPlatform; before?: string; after?: string };

/** The paths of the files that differ. An entry that only moved shows up here and nowhere else. */
export type ChangedPaths = { added: Array<string>; removed: Array<string>; changed: Array<string> };

/** Whether an entry is retired has a list of its own. */
const RETIRED = ["retired"];

/** Every patch has a new version, and the floors have a place of their own in the report. */
const REPORTED_INFO = ["version", "minClientVersion"];

/** An entry as far as its id tells, and whether the pack retires it. */
type KnownEntry = { file: string; id: string; retired: boolean };

/** Which files differ between two packs. */
export function changedPaths(
    before: PackVersion["fileHashes"],
    after: PackVersion["fileHashes"]
): ChangedPaths {
    return {
        added: Object.keys(after)
            .filter((path) => !Object.hasOwn(before, path))
            .toSorted(),
        removed: Object.keys(before)
            .filter((path) => !Object.hasOwn(after, path))
            .toSorted(),
        changed: Object.keys(after)
            .filter((path) => Object.hasOwn(before, path) && before[path] !== after[path])
            .toSorted(),
    };
}

/**
 * What differs between the files of two valid packs, by file, as the packs write it: a default that
 * is written out now is a change. Entries are compared by kind and id, so one that moved to another
 * file is only listed when something else about it changed.
 */
export function packChanges(before: PackFiles, after: PackFiles): Array<FileChanges> {
    const changes = new ChangesByFile(true);
    const kinds = new Set([...before.kinds, ...after.kinds].map(({ kind }) => kind));

    for (const kind of kinds) {
        const [old, current] = [before, after].map(({ kinds: sources }) =>
            sources.find((source) => source.kind === kind)
        );
        const [oldEntries, entries] = [entriesOf(old), entriesOf(current)];
        compareIds(changes, knownEntries(oldEntries), knownEntries(entries));

        for (const [id, { file, json }] of entries) {
            const was = oldEntries.get(id);
            const fields = was
                ? fieldChanges(`${kind}.${id}`, without(was.json, RETIRED), without(json, RETIRED))
                : [];
            if (fields.length > 0) {
                changes.of(file).changed?.push({ id, fields });
            }
        }

        const settings = [
            ...fieldChanges(kind, settingsOfKind(old), settingsOfKind(current)),
            ...orderChange(kind, [...oldEntries.keys()], [...entries.keys()]),
        ];
        if (settings.length > 0) {
            changes.of(current?.folder ? `${kind}/` : `${kind}.json`).settings?.push(...settings);
        }
    }

    const info = fieldChanges(
        "pack",
        without(before.info.json, REPORTED_INFO),
        without(after.info.json, REPORTED_INFO)
    );
    if (info.length > 0) {
        changes.of(after.info.path).settings?.push(...info);
    }

    return changes.list();
}

/**
 * The same as far as the ids of the earlier pack tell it. `retiredBefore` lists its retired entries
 * as `<kind>.<id>`; null when that isn't known, and then nothing is reported as retired.
 */
export function idChanges(
    before: { idManifest: PackVersion["idManifest"]; retired: ReadonlyArray<string> | null },
    after: { idManifest: PackVersion["idManifest"]; retired: ReadonlyArray<string> }
): Array<FileChanges> {
    const changes = new ChangesByFile(false);
    // Without it, an entry counts as having been what it is now.
    const retired = new Set(after.retired);
    const retiredBefore = before.retired ? new Set(before.retired) : retired;
    compareIds(
        changes,
        manifestEntries(before.idManifest, retiredBefore),
        manifestEntries(after.idManifest, retired)
    );

    return changes.list();
}

/** The oldest app version of each platform where it differs. */
export function floorChanges(before: PackInfo, after: PackInfo): Array<FloorChange> {
    return FLOOR_PLATFORMS.flatMap((platform) => {
        const [was, is] = [before.minClientVersion[platform], after.minClientVersion[platform]];

        return was === is
            ? []
            : [
                  {
                      platform,
                      ...(was !== undefined && { before: was }),
                      ...(is !== undefined && { after: is }),
                  },
              ];
    });
}

/** Collects changes by file, and lists the files in the order of their paths. */
class ChangesByFile {
    private readonly files = new Map<string, FileChanges>();

    constructor(private readonly knowsFields: boolean) {}

    of(file: string): FileChanges {
        let changes = this.files.get(file);
        if (!changes) {
            changes = {
                file,
                added: [],
                removed: [],
                retired: [],
                restored: [],
                changed: this.knowsFields ? [] : null,
                settings: this.knowsFields ? [] : null,
            };
            this.files.set(file, changes);
        }

        return changes;
    }

    list(): Array<FileChanges> {
        return [...this.files.values()].toSorted((left, right) =>
            left.file < right.file ? -1 : 1
        );
    }
}

/** Both by `<kind>.<id>`, or by the id alone when they are of one kind. */
function compareIds(
    changes: ChangesByFile,
    before: ReadonlyMap<string, KnownEntry>,
    after: ReadonlyMap<string, KnownEntry>
): void {
    for (const [key, { file, id }] of before) {
        if (!after.has(key)) {
            changes.of(file).removed.push(id);
        }
    }
    for (const [key, { file, id, retired }] of after) {
        const was = before.get(key);
        if (!was) {
            changes.of(file).added.push(id);
        } else if (retired && !was.retired) {
            changes.of(file).retired.push(id);
        } else if (!retired && was.retired) {
            changes.of(file).restored.push(id);
        }
    }
}

function entriesOf(source: KindSource | undefined): Map<string, { file: string; json: unknown }> {
    return new Map(
        source?.files.flatMap(({ path, json }) =>
            definedEntries(source.kind, json).map((entry) => [
                entry.id,
                { file: path, json: entry.json },
            ])
        )
    );
}

function knownEntries(
    entries: ReadonlyMap<string, { file: string; json: unknown }>
): Map<string, KnownEntry> {
    return new Map(
        [...entries].map(([id, { file, json }]) => [
            id,
            { file, id, retired: isRecord(json) && json.retired === true },
        ])
    );
}

function manifestEntries(
    idManifest: PackVersion["idManifest"],
    retired: ReadonlySet<string>
): Map<string, KnownEntry> {
    return new Map(
        Object.entries(idManifest).flatMap(([file, ids]) =>
            ids.map((id) => {
                const key = `${kindOfFile(file)}.${id}`;
                return [key, { file, id, retired: retired.has(key) }];
            })
        )
    );
}

/** A kind without settings has none before and after, so a missing file is an empty one. */
function settingsOfKind(source: KindSource | undefined): Record<string, unknown> {
    return Object.assign(
        {},
        ...(source?.files.map(({ json }) => settingsOf(source.kind, json) ?? {}) ?? [])
    );
}

/** `json` without the `fields` that the report lists elsewhere. */
function without(json: unknown, fields: ReadonlyArray<string>): unknown {
    return isRecord(json)
        ? Object.fromEntries(Object.entries(json).filter(([field]) => !fields.includes(field)))
        : json;
}
