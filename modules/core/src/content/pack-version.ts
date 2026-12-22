import type { PackShape } from "./pack-shape.js";

/** Which pack something ran on: the game, its declared version and the hash of all its files. */
export type PackIdentity = { packId: string; version: string; hash: string };

/** One exact state of a pack, with what later versions are compared with. */
export type PackVersion = PackIdentity & {
    /** The hash of every file by its path in the pack, such as `buildings/hall.json`. */
    fileHashes: Record<string, string>;
    /** The ids every content file defines, by its path. */
    idManifest: Record<string, Array<string>>;
    shape: PackShape;
};

/** The kind that the pack file at `path` belongs to: `units` for `units.json` and `units/a.json`. */
export function kindOfFile(path: string): string {
    return path.replace(/(\/.*|\.json)$/, "");
}

/**
 * Every id the pack defines, as `<kind>.<id>`, such as `units.archer` or `map.spawns.north-camp`.
 * The file an entry is in doesn't count, so moving it to another one changes nothing here.
 */
export function definedKeys({ idManifest }: Pick<PackVersion, "idManifest">): Set<string> {
    return new Set(
        Object.entries(idManifest).flatMap(([path, ids]) =>
            ids.map((id) => `${kindOfFile(path)}.${id}`)
        )
    );
}

/**
 * What a client learns of the pack a server runs. `files` holds the key of every file clients get,
 * by its path: the SHA-256 of its bytes. `hash` is the hash of those keys and paths only, so it changes
 * exactly when something a client can download changes, and tells nothing about what it can't.
 */
export type PackManifest = {
    id: string;
    version: string;
    hash: string;
    files: Record<string, string>;
};

/** The pack as clients see it: its manifest, and the JSON text of each file by its key. */
export type ClientPack = { manifest: PackManifest; files: ReadonlyMap<string, string> };
