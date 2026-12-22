import { createHash } from "node:crypto";

import {
    clientPackInfo,
    isServerOnly,
    packShape,
    parseContentPack,
    parsePackInfo,
    type ClientPack,
    type ContentPack,
    type ContentPackFiles,
    type EntryFiles,
    type PackInfo,
    type PackVersion,
} from "@4x-engine/core";
import { canonicalJson, hashJson } from "@4x-engine/persistence";

import { definedIds, mergeKind } from "./kind-entries.js";
import { readPackFiles, type KindSource, type PackFile, type PackFiles } from "./pack-files.js";

/** A content pack that passed validation. */
export type LoadedPack = {
    info: PackInfo;
    content: ContentPack;
    version: PackVersion;
    /** What clients may download of it. */
    client: ClientPack;
};

/**
 * Reads a content pack's JSON files from `directory` and validates them. pack.json, resources.json
 * and the buildings are required; everything else is optional.
 *
 * Throws `INVALID_CONTENT_PACK` for a pack that fails validation and `PACK_DUPLICATE_KIND_SOURCE`
 * for one that defines something in two places, so a broken pack stops the boot.
 */
export function loadPack(directory: string): LoadedPack {
    return validatePack(readPackFiles(directory));
}

/** Validates a pack whose files are already read. Throws like `loadPack`. */
export function validatePack(pack: PackFiles): LoadedPack {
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
        shape: packShape(content),
    };

    const client = clientView(info, [
        { path: pack.info.path, json: clientPackInfo(info) },
        ...files.filter(({ path }) => !isServerOnly(info, path)),
    ]);

    return { info, content, version, client };
}

/** Only the content of the pack in `directory`; fails like `loadPack`. */
export function loadContentPack(directory: string): ContentPack {
    return loadPack(directory).content;
}

/**
 * Each file as the canonical JSON its stored hash covers, keyed by the SHA-256 of that text, so a
 * key is both the hash of what a client gets and the file's hash in `pack_versions`. `pack.json`
 * comes cut down to what clients may read, so its key is its own.
 */
function clientView(info: PackInfo, files: ReadonlyArray<PackFile>): ClientPack {
    const texts = new Map<string, string>();
    const keys: Record<string, string> = {};
    for (const { path, json } of files) {
        const text = canonicalJson(json);
        const key = createHash("sha256").update(text).digest("hex");
        texts.set(key, text);
        keys[path] = key;
    }

    return {
        manifest: { id: info.id, version: info.version, hash: hashJson(keys), files: keys },
        files: texts,
    };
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
