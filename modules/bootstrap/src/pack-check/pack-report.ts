import {
    DomainError,
    findBootProblems,
    retiredKeys,
    type BootedPack,
    type PackIdentity,
} from "@4x-engine/core";
import type { StoredPack } from "@4x-engine/persistence";

import { validatePack, type LoadedPack } from "../content/content-pack-loader.js";
import type { PackFiles } from "../content/pack-files.js";
import {
    changedPaths,
    floorChanges,
    idChanges,
    packChanges,
    type ChangedPaths,
    type FileChanges,
    type FloorChange,
} from "./pack-changes.js";

/** What a pack is compared with: nothing, another pack, or every pack a database has run. */
export type Previous =
    | { source: "none" }
    | { source: "pack"; files: PackFiles; pack: LoadedPack }
    | { source: "database"; history: ReadonlyArray<StoredPack> };

/** What `pack:check` found. With `--json` it is printed as it is. */
export type PackReport = {
    /** Whether a server would boot with the pack, as far as `notChecked` leaves it known. */
    boots: boolean;
    /** Null when it is no valid pack. */
    pack: PackIdentity | null;
    /** The previous pack, or the database's active one; null when there is none. */
    comparedWith: ({ source: "pack" | "database" } & PackIdentity) | null;
    /** What stops the boot, with the codes of the boot. */
    violations: Array<{ code: string; message: string }>;
    /** Null when there is nothing to compare with. */
    changes: Changes | null;
    /** What could stop the boot, or differ, and can't be known from what it was compared with. */
    notChecked: Array<string>;
};

export type Changes = {
    paths: ChangedPaths;
    files: Array<FileChanges>;
    /** Null when the earlier floors aren't known. */
    minClientVersion: Array<FloorChange> | null;
};

/**
 * Checks the pack as a server would when it boots, with the same code and with nothing allowed that
 * only development may allow, and lists what it changes. Writes nothing.
 */
export function checkPack(files: PackFiles, previous: Previous): PackReport {
    let pack: LoadedPack;
    try {
        pack = validatePack(files);
    } catch (error) {
        return invalidPack(error);
    }

    const history = historyOf(previous);
    const violations = findBootProblems(pack.version, history);
    const active = history.find((booted) => booted.active);

    return {
        boots: violations.length === 0,
        pack: identityOf(pack.version),
        comparedWith:
            active && previous.source !== "none"
                ? { source: previous.source, ...identityOf(active) }
                : null,
        violations,
        changes: changesOf(files, pack, previous),
        notChecked: notCheckedWith(previous),
    };
}

/**
 * The report of a pack that isn't valid, which nothing can be compared with. Throws `error` when it
 * isn't about the pack.
 */
export function invalidPack(error: unknown): PackReport {
    if (!(error instanceof DomainError)) {
        throw error;
    }

    return {
        boots: false,
        pack: null,
        comparedWith: null,
        violations: [{ code: error.code, message: error.message }],
        changes: null,
        notChecked: ["Anything else, until the pack is valid."],
    };
}

/** One previous pack counts as the active one of a database that has run nothing else. */
function historyOf(previous: Previous): ReadonlyArray<BootedPack> {
    if (previous.source === "pack") {
        return [{ ...previous.pack.version, firstBootedAt: new Date(0), active: true }];
    }

    return previous.source === "database" ? previous.history : [];
}

function changesOf(files: PackFiles, pack: LoadedPack, previous: Previous): Changes | null {
    if (previous.source === "none") {
        return null;
    }
    if (previous.source === "pack") {
        return {
            paths: changedPaths(previous.pack.version.fileHashes, pack.version.fileHashes),
            files: packChanges(previous.files, files),
            minClientVersion: floorChanges(previous.pack.info, pack.info),
        };
    }

    const active = previous.history.find((booted) => booted.active);
    if (!active) {
        return null;
    }
    return {
        paths: changedPaths(active.fileHashes, pack.version.fileHashes),
        files: idChanges(
            {
                idManifest: active.idManifest,
                // Only which entries, never when: the times are history, not part of the pack.
                retired: active.retiredAt && Object.keys(active.retiredAt),
            },
            { idManifest: pack.version.idManifest, retired: retiredKeys(pack.content) }
        ),
        minClientVersion: null,
    };
}

function notCheckedWith(previous: Previous): Array<string> {
    if (previous.source === "none") {
        return [
            "PACK_ID_MISMATCH, PACK_VERSION_REUSED, PACK_DOWNGRADE, PACK_ID_REMOVED, " +
                "PACK_LIST_SHRUNK, PACK_TIME_CHANGED: they need a previous pack (--against) or a " +
                "database (--database).",
        ];
    }
    if (previous.source === "pack") {
        return [
            "PACK_ID_REMOVED, PACK_VERSION_REUSED: compared with the previous pack only, not with " +
                "the packs before it (--database does).",
            "PACK_DOWNGRADE: only a database knows which pack ran first (--database).",
        ];
    }

    const active = previous.history.find((booted) => booted.active);
    if (!active) {
        return ["Any rule about earlier packs: this database has run none yet."];
    }
    return [
        ...(active.shape
            ? []
            : [
                  "PACK_LIST_SHRUNK, PACK_TIME_CHANGED: the database doesn't have the list lengths " +
                      "and times of its active pack yet. A server that boots that pack again with " +
                      "this engine saves them.",
              ]),
        ...(active.retiredAt
            ? []
            : ["Newly retired ids: the database doesn't have those of its active pack yet."]),
        "Changed ids, fields and minClientVersion: the database keeps no contents (--against " +
            "lists them).",
    ];
}

/** Only these fields, whatever else a version has. */
function identityOf({ packId, version, hash }: PackIdentity): PackIdentity {
    return { packId, version, hash };
}
