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

/** `quests.json`: the quests and the settings for all of them. */
type QuestFile = { quests: unknown; reset?: unknown };

/**
 * Puts the files of a kind together as if they were one, entries in the order of the files.
 *
 * Throws `PACK_DUPLICATE_KIND_SOURCE` when two files have an entry with the same id, and
 * `INVALID_CONTENT_PACK` when two files set the quest reset.
 */
export function mergeKind({ kind, folder, files }: KindSource): MergedKind {
    if (!folder) {
        return { contents: files[0].json };
    }

    requireOneFilePerId(kind, files);
    const entries = files.flatMap(({ json }) => entriesOf(kind, json));

    return {
        contents: kind === "quests" ? { ...questSettings(files), quests: entries } : entries,
        entryFiles: files.flatMap(({ path, json }) => entriesOf(kind, json).map(() => path)),
    };
}

/**
 * The ids one file of a kind defines, in its order. An id from a list inside the file has the list's
 * name in front: `spawns.north-camp`.
 */
export function definedIds(kind: Kind, json: unknown): Array<string> {
    const lists = INNER_LISTS[kind];
    if (!lists) {
        return idsOf(entriesOf(kind, json));
    }

    return lists.flatMap((list) => {
        const entries = isRecord(json) ? json[list] : undefined;
        return Array.isArray(entries) ? idsOf(entries).map((id) => `${list}.${id}`) : [];
    });
}

/** The entries of one file: a list of them, a single one, or the quests in a `quests.json`. */
function entriesOf(kind: Kind, json: unknown): ReadonlyArray<unknown> {
    const entries = kind === "quests" && isQuestFile(json) ? json.quests : json;

    return Array.isArray(entries) ? entries : [entries];
}

function idsOf(entries: ReadonlyArray<unknown>): Array<string> {
    return entries.flatMap((entry) =>
        isRecord(entry) && typeof entry.id === "string" ? [entry.id] : []
    );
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

/** What the files set next to their quests. Unknown fields stay, for the validation to refuse. */
function questSettings(files: ReadonlyArray<PackFile>): Record<string, unknown> {
    const resets = files.filter(({ json }) => isQuestFile(json) && json.reset !== undefined);
    if (resets.length > 1) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack: ${resets.map(({ path }) => path).join(" and ")} both set reset`
        );
    }

    return Object.assign({}, ...files.map(({ json }) => (isQuestFile(json) ? json : {})));
}

/** A single quest has no `quests`, so that tells the two apart. */
function isQuestFile(json: unknown): json is QuestFile {
    return isRecord(json) && "quests" in json;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
