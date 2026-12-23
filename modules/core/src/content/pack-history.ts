import { PackErrors } from "./pack-errors.js";
import type { PackShape } from "./pack-shape.js";
import { definedKeys, type PackVersion } from "./pack-version.js";

/** A pack a database has run. At most one of them is active: the one servers run now. */
export type BootedPack = Omit<PackVersion, "shape"> & {
    firstBootedAt: Date;
    active: boolean;
    /** Null for a pack that last became active before its shape was kept. */
    shape: PackShape | null;
};

/** What development may allow. Each one turns off one rule, and only that one. */
export type BootOptions = {
    /** Lets an older pack run again. */
    allowDowngrade?: boolean;
    /** Lets a pack leave out ids that earlier packs had. */
    allowIdRemoval?: boolean;
    /** Lets the game's days and weeks start at another time than before. */
    allowTimeChange?: boolean;
};

/** One thing that keeps a valid pack from running on a database. `message` starts with `code`. */
export type BootProblem = { code: keyof typeof PackErrors; message: string };

/**
 * Checks that `pack` may become the active one of a database that has run the packs in `history`.
 *
 * Throws the code of the first problem that `findBootProblems` finds, with the messages of all of
 * them, one per line.
 */
export function requireBootable(
    pack: PackVersion,
    history: ReadonlyArray<BootedPack>,
    options: BootOptions = {}
): void {
    const problems = findBootProblems(pack, history, options);
    if (problems.length > 0) {
        const messages = problems.map(({ message }) => message);
        throw PackErrors[problems[0].code](messages.join("\n"));
    }
}

/**
 * Everything that keeps `pack` from becoming the active one of a database that has run the packs in
 * `history`; empty when nothing does. The active pack may always boot again.
 *
 * A pack is older than the active one when this database knows its hash and first ran it before the
 * active one. An unknown hash is always new, whatever its version says, because versions are free
 * text without an order.
 *
 * The problems are `PACK_ID_MISMATCH` when the database belongs to another game, which hides all
 * others, `PACK_VERSION_REUSED` when it ran the same version with other files, `PACK_DOWNGRADE`
 * when the pack is older than the active one, a `PACK_ID_REMOVED` for each id that any pack in
 * `history` had and this one hasn't, a `PACK_LIST_SHRUNK` for each append-only list that is shorter
 * than the active pack's, and a `PACK_TIME_CHANGED` for each setting of `time.json` that differs
 * from the active pack's. The last two can't be told of an active pack whose shape isn't known.
 */
export function findBootProblems(
    pack: PackVersion,
    history: ReadonlyArray<BootedPack>,
    { allowDowngrade = false, allowIdRemoval = false, allowTimeChange = false }: BootOptions = {}
): Array<BootProblem> {
    const otherGame = history.find(({ packId }) => packId !== pack.packId);
    if (otherGame) {
        return [
            problem(
                "PACK_ID_MISMATCH",
                `pack.json has the id "${pack.packId}", but this database belongs to ` +
                    `"${otherGame.packId}"`
            ),
        ];
    }

    const active = history.find((booted) => booted.active);
    if (active?.hash === pack.hash) {
        return [];
    }

    return [
        ...reusedVersion(pack, history),
        ...(allowDowngrade ? [] : downgrade(pack, history, active)),
        ...(allowIdRemoval ? [] : removedIds(pack, history)),
        ...(active?.shape ? shrunkLists(active.shape, pack.shape) : []),
        ...(active?.shape && !allowTimeChange ? changedTime(active.shape, pack.shape) : []),
    ];
}

function reusedVersion(pack: PackVersion, history: ReadonlyArray<BootedPack>): Array<BootProblem> {
    const reused = history.find(
        ({ version, hash }) => version === pack.version && hash !== pack.hash
    );
    if (!reused) {
        return [];
    }

    return [
        problem(
            "PACK_VERSION_REUSED",
            `this database already ran version "${pack.version}" with other files. Give ` +
                `pack.json a new version. Changed since: ${changedFiles(reused, pack).join(", ")}`
        ),
    ];
}

function downgrade(
    pack: PackVersion,
    history: ReadonlyArray<BootedPack>,
    active: BootedPack | undefined
): Array<BootProblem> {
    const known = history.find(({ hash }) => hash === pack.hash);
    if (!active || !known || known.firstBootedAt > active.firstBootedAt) {
        return [];
    }

    return [
        problem(
            "PACK_DOWNGRADE",
            `pack.json has version "${pack.version}", which is older than the active ` +
                `"${active.version}". To go back to its content, give it a new version`
        ),
    ];
}

/** Compared by kind, not by file, so an entry may move between a kind's one file and its folder. */
function removedIds(pack: PackVersion, history: ReadonlyArray<BootedPack>): Array<BootProblem> {
    const kept = definedKeys(pack);
    const removed = new Set(
        history.flatMap((booted) => [...definedKeys(booted)].filter((key) => !kept.has(key)))
    );

    return [...removed].toSorted().map((key) => problem("PACK_ID_REMOVED", key));
}

/** A list of an entry the pack hasn't got is left to the rule about ids. */
function shrunkLists(before: PackShape, after: PackShape): Array<BootProblem> {
    return Object.entries(before.listLengths)
        .filter(([path, length]) => after.listLengths[path] < length)
        .map(([path, length]) =>
            problem("PACK_LIST_SHRUNK", `${path} ${length} → ${after.listLengths[path]}`)
        )
        .toSorted((left, right) => (left.message < right.message ? -1 : 1));
}

function changedTime({ time: before }: PackShape, { time: after }: PackShape): Array<BootProblem> {
    return (["dayStartsAtHourUtc", "weekStartsOn"] as const)
        .filter((setting) => before[setting] !== after[setting])
        .map((setting) =>
            problem("PACK_TIME_CHANGED", `time.${setting} ${before[setting]} → ${after[setting]}`)
        );
}

function problem(code: BootProblem["code"], message: string): BootProblem {
    return { code, message: `${code}: ${message}` };
}

/** The files that were added, removed or changed between two packs, by path. */
function changedFiles(
    before: Pick<PackVersion, "fileHashes">,
    after: Pick<PackVersion, "fileHashes">
): Array<string> {
    const paths = new Set([...Object.keys(before.fileHashes), ...Object.keys(after.fileHashes)]);

    return [...paths]
        .filter((path) => before.fileHashes[path] !== after.fileHashes[path])
        .toSorted();
}
