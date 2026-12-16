import {
    parseContentPack,
    parsePackInfo,
    type ContentPack,
    type ContentPackFiles,
    type EntryFiles,
    type PackInfo,
} from "@4x-engine/core";

import { mergeKind } from "./kind-entries.js";
import { readPackFiles, type KindSource } from "./pack-files.js";

/** A content pack that passed validation. */
export type LoadedPack = {
    info: PackInfo;
    content: ContentPack;
};

/**
 * Reads a content pack's JSON files from `directory` and validates them. pack.json, resources.json
 * and the buildings are required; everything else is optional.
 *
 * Throws `INVALID_CONTENT_PACK` for a pack that fails validation and `PACK_DUPLICATE_KIND_SOURCE`
 * for one that defines something in two places, so a broken pack stops the boot.
 */
export function loadPack(directory: string): LoadedPack {
    const { info, kinds } = readPackFiles(directory);
    const files = kinds.flatMap((source) => source.files);

    return {
        info: parsePackInfo(
            info.json,
            files.map(({ path }) => path)
        ),
        content: parseKinds(kinds),
    };
}

/** Only the content of the pack in `directory`; fails like `loadPack`. */
export function loadContentPack(directory: string): ContentPack {
    return loadPack(directory).content;
}

function parseKinds(kinds: ReadonlyArray<KindSource>): ContentPack {
    const contents: Partial<ContentPackFiles> = {};
    const entryFiles: EntryFiles = {};
    for (const source of kinds) {
        const merged = mergeKind(source);
        contents[source.kind] = merged.contents;
        entryFiles[source.kind] = merged.entryFiles;
    }

    return parseContentPack(
        { ...contents, resources: contents.resources, buildings: contents.buildings },
        entryFiles
    );
}
