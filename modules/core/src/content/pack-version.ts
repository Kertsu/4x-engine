/** Which pack something ran on: the game, its declared version and the hash of all its files. */
export type PackIdentity = { packId: string; version: string; hash: string };

/** One exact state of a pack, with what later versions are compared with. */
export type PackVersion = PackIdentity & {
    /** The hash of every file by its path in the pack, such as `buildings/hall.json`. */
    fileHashes: Record<string, string>;
    /** The ids every content file defines, by its path. */
    idManifest: Record<string, Array<string>>;
};
