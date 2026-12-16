import {
    parseContentPack,
    parsePackInfo,
    type ContentPack,
    type ContentPackFiles,
    type EntryFiles,
    type PackInfo,
    type PackVersion,
} from "@4x-engine/core";

import { hashJson } from "./json-hash.js";
import { definedIds, mergeKind } from "./kind-entries.js";
import { readPackFiles, type KindSource } from "./pack-files.js";

/** A content pack that passed validation. */
export type LoadedPack = {
    info: PackInfo;
    content: ContentPack;
    version: PackVersion;
};

/**
 * Reads a content pack's JSON files from `directory` and validates them. pack.json, resources.json
 * and the buildings are required; everything else is optional.
 *
 * Throws `INVALID_CONTENT_PACK` for a pack that fails validation and `PACK_DUPLICATE_KIND_SOURCE`
 * for one that defines something in two places, so a broken pack stops the boot.
 */
export function loadPack(directory: string): LoadedPack {
    const pack = readPackFiles(directory);
    const files = pack.kinds.flatMap((source) => source.files);

    const info = parsePackInfo(
        pack.info.json,
        files.map(({ path }) => path)
    );
    const content = parseKinds(pack.kinds);

    const fileHashes = Object.fromEntries(
        [pack.info, ...files].map(({ path, json }) => [path, hashJson(json)])
    );
    const idManifest = Object.fromEntries(
        pack.kinds.flatMap(({ kind, files: ofKind }) =>
            ofKind.map(({ path, json }) => [path, definedIds(kind, json)])
        )
    );
    const version = {
        packId: info.id,
        version: info.version,
        // The paths count too: entries that move to another file make another version.
        hash: hashJson(fileHashes),
        fileHashes,
        idManifest,
    };

    return { info, content, version };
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
