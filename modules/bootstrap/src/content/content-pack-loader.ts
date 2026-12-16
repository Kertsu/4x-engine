import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
    ContentErrors,
    parseContentPack,
    parsePackInfo,
    type ContentPack,
    type ContentPackFiles,
    type PackInfo,
} from "@4x-engine/core";

/** A content pack that passed validation. */
export type LoadedPack = {
    info: PackInfo;
    content: ContentPack;
};

const PACK_INFO_FILE = "pack.json";

/** Everything a pack may hold, each in a file of its own: `units` is `units.json`. */
const KINDS = [
    "resources",
    "buildings",
    "units",
    "classDamage",
    "encounters",
    "base",
    "profile",
    "research",
    "items",
    "roles",
    "vip",
    "signIn",
    "map",
    "events",
    "quests",
    "matches",
    "store",
    "products",
] as const satisfies ReadonlyArray<keyof ContentPackFiles>;

const REQUIRED_FILES = [PACK_INFO_FILE, "resources.json", "buildings.json"];

/**
 * Reads a content pack's JSON files from `directory` and validates them. pack.json, resources.json
 * and buildings.json are required; every other file is optional.
 *
 * Throws `INVALID_CONTENT_PACK` for a pack that fails validation, so a broken pack stops the boot.
 */
export function loadPack(directory: string): LoadedPack {
    // Names as listed: a file system that ignores case would also open `Units.json`.
    const names = new Set(readdirSync(directory));
    const missing = REQUIRED_FILES.filter((file) => !names.has(file));
    if (missing.length > 0) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack: ${directory} has no ${missing.join(", ")}`
        );
    }

    const kinds = KINDS.filter((kind) => names.has(`${kind}.json`));
    const contents = Object.fromEntries(
        kinds.map((kind) => [kind, readJson(directory, `${kind}.json`)])
    );
    const info = parsePackInfo(
        readJson(directory, PACK_INFO_FILE),
        kinds.map((kind) => `${kind}.json`)
    );

    return {
        info,
        content: parseContentPack({
            ...contents,
            resources: contents.resources,
            buildings: contents.buildings,
        }),
    };
}

/** Only the content of the pack in `directory`; fails like `loadPack`. */
export function loadContentPack(directory: string): ContentPack {
    return loadPack(directory).content;
}

function readJson(directory: string, path: string): unknown {
    try {
        return JSON.parse(readFileSync(join(directory, path), "utf8"));
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw ContentErrors.INVALID_CONTENT_PACK(`invalid content pack, in ${path}: ${reason}`);
    }
}
