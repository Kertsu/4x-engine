/**
 * Refuses migrations that Drizzle would skip, and a schema that has no migration. Runs in CI and by
 * hand, from the persistence module: `node dist/migration/check-migrations.js [base]`, where `base`
 * is the commit to compare with.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";

import { JOURNAL_FILE, parseJournal, readJournal, type JournalEntry } from "./migration-journal.js";

const MIGRATIONS = "drizzle";
const REGENERATE =
    "To fix a migration this branch adds: rebase, delete the migration (its .sql file, snapshot " +
    "and journal entry), then generate it again.";

const base = process.argv[2] ?? "origin/main";
const problems = orderProblems(baseJournal(base), readJournal(MIGRATIONS), sqlFiles());
if (problems.length === 0) {
    problems.push(...schemaProblems());
}

if (problems.length > 0) {
    process.stderr.write(`Migration check failed (compared with ${base}):\n\n`);
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exitCode = 1;
} else {
    process.stdout.write(`Migrations are in order and match schema.ts (compared with ${base}).\n`);
}

function baseJournal(commit: string): Array<JournalEntry> {
    const file = `${commit}:./${MIGRATIONS}/${JOURNAL_FILE}`;
    return parseJournal(execFileSync("git", ["show", file], { encoding: "utf8" }));
}

function sqlFiles(): Array<string> {
    return readdirSync(MIGRATIONS)
        .filter((file) => file.endsWith(".sql"))
        .map((file) => file.slice(0, -".sql".length));
}

function orderProblems(
    before: ReadonlyArray<JournalEntry>,
    after: ReadonlyArray<JournalEntry>,
    files: ReadonlyArray<string>
): Array<string> {
    const found: Array<string> = [];

    for (const entry of before) {
        const kept = after.find(({ tag }) => tag === entry.tag);
        if (!kept) {
            found.push(`${entry.tag} is on ${base} but not here. Rebase, or put it back.`);
        } else if (!isDeepStrictEqual(kept, entry)) {
            found.push(`${entry.tag} has a different journal entry on ${base}. Put it back.`);
        }
    }

    const added = after.filter((entry) => !before.some(({ tag }) => tag === entry.tag));
    const late = added.filter((entry) => !before.every((earlier) => isNewer(entry, earlier)));
    for (const { tag } of late) {
        found.push(`${tag} is not newer than the newest migration on ${base}.`);
    }

    const outOfOrder = after.filter(
        (entry, index) => index > 0 && !late.includes(entry) && !isNewer(entry, after[index - 1])
    );
    for (const { tag } of outOfOrder) {
        found.push(`${tag} is not newer than the migration before it in the journal.`);
    }

    const tags = after.map(({ tag }) => tag);
    for (const tag of tags.filter((name) => !files.includes(name))) {
        found.push(`${tag} is in the journal but has no .sql file.`);
    }
    for (const file of files.filter((name) => !tags.includes(name))) {
        found.push(`${file} is not in the journal, so it would never run.`);
    }

    return found.length > 0 ? [...found, "", REGENERATE] : found;
}

function isNewer(entry: JournalEntry, than: JournalEntry): boolean {
    return entry.when > than.when && timestampOf(entry) > timestampOf(than);
}

/** The time a file name starts with, as a number; NaN, which is never newer, when it has none. */
function timestampOf({ tag }: JournalEntry): number {
    return Number(/^(\d{14})_/.exec(tag)?.[1]);
}

/** Generates a migration in a temporary copy of the module, which must find nothing to do. */
function schemaProblems(): Array<string> {
    const copy = mkdtempSync(join(tmpdir(), "4x-migrations-"));
    try {
        cpSync(MIGRATIONS, join(copy, MIGRATIONS), { recursive: true });
        cpSync("drizzle.config.ts", join(copy, "drizzle.config.ts"));
        for (const folder of ["dist", "node_modules"]) {
            symlinkSync(resolve(folder), join(copy, folder));
        }

        // Without a terminal, drizzle-kit fails instead of waiting for an answer.
        const { error, stdout, stderr } = spawnSync(
            resolve("node_modules/.bin/drizzle-kit"),
            ["generate"],
            { cwd: copy, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
        if (error) {
            throw error;
        }

        const generated = readJournal(join(copy, MIGRATIONS)).slice(readJournal(MIGRATIONS).length);
        if (generated.length > 0) {
            const statements = generated.map(({ tag }) =>
                readFileSync(join(copy, MIGRATIONS, `${tag}.sql`), "utf8")
            );
            return [
                "schema.ts has changes without a migration:",
                "",
                ...statements,
                "",
                "Generate the migration with db:generate.",
            ];
        }

        // drizzle-kit exits with 0 after most errors, so only its own "no changes" line counts.
        if (!stdout.includes("No schema changes")) {
            return [
                "drizzle-kit could not compare schema.ts with the migrations:",
                "",
                stripVTControlCharacters(`${stdout}${stderr}`).trim(),
                "",
                "If it has a question, such as whether a column was renamed, run db:generate in a terminal.",
            ];
        }
        return [];
    } finally {
        rmSync(copy, { recursive: true, force: true });
    }
}
