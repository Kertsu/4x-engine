import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { ContentErrors, type ContentPackFiles } from "@4x-engine/core";

/** One JSON file of a pack. `path` is the same on every system: `buildings/hall.json`. */
export type PackFile = { path: string; json: unknown };

/** What a pack can hold, such as `units`. */
export type Kind = keyof ContentPackFiles;

/** Where a kind comes from: its one file, or every file of its folder in the order of their names. */
export type KindSource = { kind: Kind; folder: boolean; files: ReadonlyArray<PackFile> };

/** Every file of a pack as read, before anything of it is checked. */
export type PackFiles = { info: PackFile; kinds: Array<KindSource> };

const PACK_INFO_FILE = "pack.json";

/** Always one file. */
const FILE_KINDS = [
    "resources",
    "classDamage",
    "base",
    "profile",
    "time",
    "vip",
    "signIn",
    "chat",
    "notifications",
    "map",
    "matches",
] as const satisfies ReadonlyArray<Kind>;

/** One file, or a folder of files that hold one entry or a list of them each. */
const LIST_KINDS = [
    "buildings",
    "units",
    "encounters",
    "research",
    "items",
    "roles",
    "commanders",
    "events",
    "quests",
    "store",
    "products",
    "drops",
] as const satisfies ReadonlyArray<Kind>;

const REQUIRED_KINDS: ReadonlyArray<Kind> = ["resources", "buildings"];

/**
 * Plain names only: they are the same on every file system, sort the same everywhere and fit in a
 * URL.
 */
const ENTRY_FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/;

/**
 * Reads every file of the pack in `directory`. Only files of the pack's kinds count; anything else
 * next to them is ignored.
 *
 * Throws `PACK_DUPLICATE_KIND_SOURCE` for a kind that is both a file and a folder, and
 * `INVALID_CONTENT_PACK` when a required file is missing, a file isn't JSON, or a kind's folder
 * can't be one, is empty or holds something else than `.json` files.
 */
export function readPackFiles(directory: string): PackFiles {
    // Names as listed: a file system that ignores case would also open `Units.json`.
    const names = new Set(readdirSync(directory));
    const isFolder = (name: string) =>
        names.has(name) && statSync(join(directory, name)).isDirectory();

    const misplaced = FILE_KINDS.find(isFolder);
    if (misplaced) {
        throw invalid(`${misplaced} can't be a folder; use ${misplaced}.json`);
    }

    const kinds: Array<KindSource> = [];
    for (const kind of [...FILE_KINDS, ...LIST_KINDS]) {
        const file = `${kind}.json`;
        const folder = isFolder(kind);
        if (folder && names.has(file)) {
            throw ContentErrors.PACK_DUPLICATE_KIND_SOURCE(
                `PACK_DUPLICATE_KIND_SOURCE: the pack has both ${file} and a ${kind}/ folder; keep one`
            );
        }

        if (folder) {
            kinds.push({ kind, folder, files: readFolder(directory, kind) });
        } else if (names.has(file)) {
            kinds.push({ kind, folder, files: [readJson(directory, file)] });
        }
    }

    const missing = [
        ...(names.has(PACK_INFO_FILE) ? [] : [PACK_INFO_FILE]),
        ...REQUIRED_KINDS.filter((kind) => !kinds.some((source) => source.kind === kind)).map(
            (kind) => `${kind}.json`
        ),
    ];
    if (missing.length > 0) {
        throw invalid(`${directory} has no ${missing.join(", ")}`);
    }

    return { info: readJson(directory, PACK_INFO_FILE), kinds };
}

/**
 * Everything but hidden files must be a file of entries, so a misspelled one (`hall.JSON`) or a
 * nested folder never drops entries unnoticed.
 */
function readFolder(directory: string, kind: Kind): Array<PackFile> {
    // Without a compare function it sorts by code unit, the same in every locale.
    const names = readdirSync(join(directory, kind))
        .filter((name) => !name.startsWith("."))
        .toSorted();
    if (names.length === 0) {
        throw invalid(`the ${kind}/ folder has no files`);
    }

    return names.map((name) => {
        const path = `${kind}/${name}`;
        if (!ENTRY_FILE_NAME.test(name) || !statSync(join(directory, path)).isFile()) {
            throw invalid(
                `${path} doesn't belong there; a ${kind}/ folder holds only .json files, ` +
                    `named with letters, digits, ".", "_" and "-"`
            );
        }

        return readJson(directory, path);
    });
}

function readJson(directory: string, path: string): PackFile {
    try {
        return { path, json: JSON.parse(readFileSync(join(directory, path), "utf8")) };
    } catch (error) {
        throw invalid(`in ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function invalid(problem: string) {
    return ContentErrors.INVALID_CONTENT_PACK(`invalid content pack: ${problem}`);
}
