import { ContentErrors } from "@4x-engine/core";

import type { Kind, KindSource, PackFile } from "./pack-files.js";

/** A kind in the form of its one file, and the file each entry came from when it is a folder. */
export type MergedKind = { contents: unknown; entryFiles?: ReadonlyArray<string> };

/** Lists inside the one object of a kind. Two of them may use the same id for different things. */
const INNER_LISTS: Partial<Record<Kind, ReadonlyArray<string>>> = {
    base: ["allianceRanks", "allianceTitles"],
    map: ["spawns", "nodes"],
    profile: ["avatars", "frames"],
};

/** An entry of a pack file. An id from a list inside the file has the list's name in front. */
export type DefinedEntry = { id: string; json: unknown };

/** The form of `quests.json`. */
type QuestFile = { quests: unknown };

/**
 * Puts the files of a kind together as if they were one, entries in the order of the files.
 *
 * Throws `PACK_DUPLICATE_KIND_SOURCE` when two files have an entry with the same id.
 */
export function mergeKind({ kind, folder, files }: KindSource): MergedKind {
    if (!folder) {
        return { contents: files[0].json };
    }

    requireOneFilePerId(kind, files);
    const entries = files.flatMap(({ json }) => entriesOf(kind, json));

    return {
        contents: kind === "quests" ? { ...fieldsOfQuestFiles(files), quests: entries } : entries,
        entryFiles: files.flatMap(({ path, json }) => entriesOf(kind, json).map(() => path)),
    };
}

/**
 * The entries with an id that one file of a kind defines, in its order. An id from a list inside
 * the file has the list's name in front: `spawns.north-camp`.
 */
export function definedEntries(kind: Kind, json: unknown): Array<DefinedEntry> {
    const lists = INNER_LISTS[kind];
    if (!lists) {
        return withIds(entriesOf(kind, json));
    }

    return lists.flatMap((list) => {
        const entries = isRecord(json) ? json[list] : undefined;
        return Array.isArray(entries)
            ? withIds(entries).map((entry) => ({ ...entry, id: `${list}.${entry.id}` }))
            : [];
    });
}

/** The ids of `definedEntries`. */
export function definedIds(kind: Kind, json: unknown): Array<string> {
    return definedEntries(kind, json).map(({ id }) => id);
}

/**
 * What a file of a kind says outside its entries, such as the size of the map or all of
 * `vip.json`; undefined for a file that is only entries.
 */
export function settingsOf(kind: Kind, json: unknown): Record<string, unknown> | undefined {
    if (!isRecord(json) || definedEntries(kind, json).some((entry) => entry.json === json)) {
        return undefined;
    }

    const lists = kind === "quests" ? ["quests"] : (INNER_LISTS[kind] ?? []);
    return Object.fromEntries(Object.entries(json).filter(([field]) => !lists.includes(field)));
}

/** The entries of one file: a list of them, a single one, or the quests in a `quests.json`. */
function entriesOf(kind: Kind, json: unknown): ReadonlyArray<unknown> {
    const entries = kind === "quests" && isQuestFile(json) ? json.quests : json;

    return Array.isArray(entries) ? entries : [entries];
}

function withIds(entries: ReadonlyArray<unknown>): Array<DefinedEntry> {
    return entries.flatMap((json) =>
        isRecord(json) && typeof json.id === "string" ? [{ id: json.id, json }] : []
    );
}

function idsOf(entries: ReadonlyArray<unknown>): Array<string> {
    return withIds(entries).map(({ id }) => id);
}

/** The same id twice in one file is left to the pack's validation, as for a kind of one file. */
function requireOneFilePerId(kind: Kind, files: ReadonlyArray<PackFile>) {
    const fileById = new Map<string, string>();
    for (const { path, json } of files) {
        for (const id of idsOf(entriesOf(kind, json))) {
            const other = fileById.get(id) ?? path;
            if (other !== path) {
                throw ContentErrors.PACK_DUPLICATE_KIND_SOURCE(
                    `PACK_DUPLICATE_KIND_SOURCE: "${id}" is in both ${other} and ${path}`
                );
            }
            fileById.set(id, path);
        }
    }
}

/** Whatever else the files have next to their quests, for the validation to refuse. */
function fieldsOfQuestFiles(files: ReadonlyArray<PackFile>): Record<string, unknown> {
    return Object.assign({}, ...files.map(({ json }) => (isQuestFile(json) ? json : {})));
}

/** A single quest has no `quests`, so that tells the two apart. */
function isQuestFile(json: unknown): json is QuestFile {
    return isRecord(json) && "quests" in json;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
