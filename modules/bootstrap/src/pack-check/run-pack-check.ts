import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { DomainError } from "@4x-engine/core";
import { readPackHistory } from "@4x-engine/persistence";

import { validatePack } from "../content/content-pack-loader.js";
import { readPackFiles, type PackFiles } from "../content/pack-files.js";
import { formatReport } from "./format-report.js";
import { checkPack, invalidPack, type PackReport, type Previous } from "./pack-report.js";

/** A server would boot with the pack. */
export const BOOTS = 0;
/** A server would refuse the pack. */
export const REFUSED = 1;
/** The check couldn't be made, so nothing is known about the pack. */
export const NOT_CHECKED = 2;

const USAGE = `Usage: pack:check <packDir> [--against <previousPackDir> | --database <url>] [--json]

Checks a content pack as a server would when it boots, and lists what it changes.
  --against <dir>   compare it with another version of the pack
  --database <url>  compare it with every pack this database has run; reads only
  --json            print the report as JSON
Exits with 0 when a server would boot with it, 1 when not, 2 when it couldn't check.`;

/** What people can do about a database's answer. Its own message may quote the URL. */
const DATABASE_ADVICE: ReadonlyMap<string, string> = new Map([
    ["28000", "it refused the user"],
    ["28P01", "it refused the user or the password"],
    ["3D000", "it has no database of that name"],
    ["42501", "the user may not read pack_versions; grant it select"],
    ["42P01", "the user can't see pack_versions; grant it usage of its schema and select"],
]);

/** Why the check couldn't be made, in words that hold no secret. */
class CheckFailed extends Error {}

type Output = { exitCode: number; stdout: string; stderr: string };

/**
 * The command `pack:check` with these arguments. Folders are relative to `directory`. Never throws
 * for a pack, a database or arguments that are wrong: the exit code and `stderr` say so.
 */
export async function runPackCheck(
    args: ReadonlyArray<string>,
    directory: string
): Promise<Output> {
    try {
        const { packDir, against, database, json, help } = argumentsOf(args);
        if (help) {
            return { exitCode: BOOTS, stdout: `${USAGE}\n`, stderr: "" };
        }

        // First, so that a wrong option or an unreachable database never passes for a checked pack.
        const previous = await previousOf(against && resolve(directory, against), database);
        const report = reportOf(resolve(directory, packDir), previous);

        return {
            exitCode: report.boots ? BOOTS : REFUSED,
            stdout: json ? `${JSON.stringify(report, null, 4)}\n` : formatReport(report),
            stderr: "",
        };
    } catch (error) {
        if (error instanceof CheckFailed) {
            return { exitCode: NOT_CHECKED, stdout: "", stderr: `${error.message}\n` };
        }
        throw error;
    }
}

function argumentsOf(args: ReadonlyArray<string>) {
    const parsed = (() => {
        try {
            return parseArgs({
                args: [...args],
                allowPositionals: true,
                options: {
                    against: { type: "string" },
                    database: { type: "string" },
                    json: { type: "boolean", default: false },
                    help: { type: "boolean", default: false },
                },
            });
        } catch {
            // Not Node's own message: it can quote an argument, such as the URL of a database.
            throw wrongArguments("An option is unknown or has no value.");
        }
    })();

    const { values, positionals } = parsed;
    if (values.help) {
        return { ...values, packDir: "" };
    }
    if (positionals.length !== 1) {
        throw wrongArguments(`Name one pack folder; got ${positionals.length}.`);
    }
    // An option mixed up: the messages about a folder name it, and this one may hold a password.
    if ([positionals[0], values.against].some((folder) => folder?.includes("://"))) {
        throw wrongArguments(
            "A pack folder can't be a URL. The URL of a database goes after --database."
        );
    }
    if (values.against !== undefined && values.database !== undefined) {
        throw wrongArguments("Use --against or --database, not both.");
    }

    return { ...values, packDir: positionals[0] };
}

function wrongArguments(problem: string): CheckFailed {
    return new CheckFailed(`${problem}\n\n${USAGE}`);
}

async function previousOf(
    against: string | undefined,
    database: string | undefined
): Promise<Previous> {
    if (database !== undefined) {
        return { source: "database", history: await historyIn(database) };
    }
    if (against === undefined) {
        return { source: "none" };
    }

    try {
        const files = readFolder(against);
        return { source: "pack", files, pack: validatePack(files) };
    } catch (error) {
        if (error instanceof DomainError) {
            throw new CheckFailed(
                `The previous pack in ${against} isn't valid for this engine, so there is nothing ` +
                    `to compare with.\n${error.code}: ${error.message}`
            );
        }
        throw error;
    }
}

function reportOf(packDir: string, previous: Previous): PackReport {
    let files: PackFiles;
    try {
        files = readFolder(packDir);
    } catch (error) {
        if (error instanceof CheckFailed) {
            throw error;
        }
        // A file that isn't JSON or doesn't belong there: a pack, but a broken one.
        return invalidPack(error);
    }

    return checkPack(files, previous);
}

function readFolder(path: string): PackFiles {
    try {
        return readPackFiles(path);
    } catch (error) {
        const code = systemCode(error);
        if (code) {
            throw new CheckFailed(`Can't read the pack folder ${path} (${code}).`);
        }
        throw error;
    }
}

async function historyIn(url: string) {
    if (!/^postgres(ql)?:\/\//.test(url)) {
        throw new CheckFailed("--database takes a URL that starts with postgres://.");
    }

    try {
        return await readPackHistory(url);
    } catch (error) {
        // Never the message: it can name the user, the host or, from a URL with a character that
        // should have been encoded, a part of the password.
        const code = databaseCode(error);
        const advice = DATABASE_ADVICE.get(code);
        throw new CheckFailed(
            `Couldn't read the packs of the database (${code})${advice ? `: ${advice}` : ""}.`
        );
    }
}

/** The first code of Node or Postgres in `error` and its causes. */
function databaseCode(error: unknown): string {
    for (let current = error; current instanceof Error; current = current.cause) {
        const code = current instanceof DomainError ? undefined : systemCode(current);
        if (code) {
            return code;
        }
    }

    return error instanceof DomainError ? error.code : "no answer";
}

/** The code of an error from Node or Postgres, such as `ENOENT`; not that of a domain error. */
function systemCode(error: unknown): string | undefined {
    return error instanceof Error &&
        !(error instanceof DomainError) &&
        "code" in error &&
        typeof error.code === "string"
        ? error.code
        : undefined;
}
