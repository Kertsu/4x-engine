import { PackErrors } from "./pack-errors.js";
import type { PackVersion } from "./pack-version.js";

/** A pack a database has run. At most one of them is active: the one servers run now. */
export type BootedPack = PackVersion & { firstBootedAt: Date; active: boolean };

export type BootOptions = {
    /** Lets an older pack run again, for development. */
    allowDowngrade?: boolean;
};

/**
 * Checks that `pack` may become the active one of a database that has run the packs in `history`.
 *
 * A pack is older than the active one when this database knows its hash and first ran it before the
 * active one. An unknown hash is always new, whatever its version says, because versions are free
 * text without an order.
 *
 * Throws `PACK_ID_MISMATCH` when the database belongs to another game, `PACK_VERSION_REUSED` when
 * it ran the same version with other files, and `PACK_DOWNGRADE` when the pack is older than the
 * active one and `allowDowngrade` isn't set.
 */
export function requireBootable(
    pack: PackVersion,
    history: ReadonlyArray<BootedPack>,
    { allowDowngrade = false }: BootOptions = {}
): void {
    const otherGame = history.find(({ packId }) => packId !== pack.packId);
    if (otherGame) {
        throw PackErrors.PACK_ID_MISMATCH(
            `PACK_ID_MISMATCH: pack.json has the id "${pack.packId}", but this database belongs ` +
                `to "${otherGame.packId}"`
        );
    }

    const reused = history.find(
        ({ version, hash }) => version === pack.version && hash !== pack.hash
    );
    if (reused) {
        throw PackErrors.PACK_VERSION_REUSED(
            `PACK_VERSION_REUSED: this database already ran version "${pack.version}" with other ` +
                `files. Give pack.json a new version. Changed since: ` +
                changedFiles(reused, pack).join(", ")
        );
    }

    const active = history.find((booted) => booted.active);
    const known = history.find(({ hash }) => hash === pack.hash);
    const isOlder =
        active && known && known !== active && known.firstBootedAt <= active.firstBootedAt;
    if (isOlder && !allowDowngrade) {
        throw PackErrors.PACK_DOWNGRADE(
            `PACK_DOWNGRADE: pack.json has version "${pack.version}", which is older than the ` +
                `active "${active.version}". To go back to its content, give it a new version`
        );
    }
}

/** The files that were added, removed or changed between two packs, by path. */
function changedFiles(before: PackVersion, after: PackVersion): Array<string> {
    const paths = new Set([...Object.keys(before.fileHashes), ...Object.keys(after.fileHashes)]);

    return [...paths]
        .filter((path) => before.fileHashes[path] !== after.fileHashes[path])
        .toSorted();
}
