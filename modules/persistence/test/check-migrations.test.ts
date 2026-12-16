import { execFileSync, spawnSync } from "node:child_process";
import {
    appendFileSync,
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

// Each test runs git and up to three Node processes, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Vitest can't end a test that waits for a process, so each process needs a limit of its own. */
const PROCESS_LIMIT = { timeout: 50_000 };

type Entry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };

const source = fileURLToPath(new URL("..", import.meta.url));
const checkScript = join(source, "dist/migration/check-migrations.js");
const NEW_COLUMN = `name: text("name").notNull(),`;

/** A real repository holding a copy of this module, with `main` as it is here. */
let module: string;

beforeEach(() => {
    const repository = realpathSync(mkdtempSync(join(tmpdir(), "4x-check-migrations-")));
    onTestFinished(() => rmSync(repository, { recursive: true, force: true }));

    module = join(repository, "modules/persistence");
    mkdirSync(module, { recursive: true });
    for (const path of ["drizzle", "drizzle.config.ts", "dist"]) {
        cpSync(join(source, path), join(module, path), { recursive: true });
    }
    symlinkSync(join(source, "node_modules"), join(module, "node_modules"));
    writeFileSync(join(repository, ".gitignore"), "node_modules\ndist\n");

    git("init", "--quiet", "--initial-branch=main", repository);
    commit();
    git("switch", "--quiet", "--create", "feature");
});

function git(...args: Array<string>): string {
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
    return execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
        cwd: module,
        encoding: "utf8",
        ...PROCESS_LIMIT,
    });
}

function commit(): void {
    git("add", "--all");
    git("commit", "--quiet", "--message", "change");
}

function check(base = "main") {
    const { error, status, stdout, stderr } = spawnSync(process.execPath, [checkScript, base], {
        cwd: module,
        encoding: "utf8",
        ...PROCESS_LIMIT,
    });
    if (error) {
        throw error;
    }
    return { status, output: `${stdout}${stderr}` };
}

function readEntries(): Array<Entry> {
    return JSON.parse(readFileSync(join(module, "drizzle/meta/_journal.json"), "utf8")).entries;
}

function writeEntries(entries: ReadonlyArray<Entry>): void {
    const journal = { version: "7", dialect: "postgresql", entries };
    writeFileSync(join(module, "drizzle/meta/_journal.json"), JSON.stringify(journal, null, 2));
}

function addMigration(tag: string, when: number, position = readEntries().length): void {
    const entries = readEntries();
    writeFileSync(join(module, `drizzle/${tag}.sql`), "select 1;");
    const entry = { idx: position, version: "7", when, tag, breakpoints: true };
    writeEntries(entries.toSpliced(position, 0, entry));
}

function editSchema(from: string, to: string): void {
    const path = join(module, "dist/schema.js");
    const schema = readFileSync(path, "utf8");
    expect(schema).toContain(from);
    writeFileSync(path, schema.replace(from, to));
}

describe("migration order", () => {
    const tomorrow = Date.UTC(2099, 0, 2);
    const dayAfter = Date.UTC(2099, 0, 3);

    beforeEach(() => {
        git("switch", "--quiet", "main");
        addMigration("20990102000000_on_main", tomorrow);
        commit();
        git("switch", "--quiet", "--create", "late");
    });

    it.each([
        ["an older `when`", "20990103000000_added", tomorrow - 1],
        ["an equal `when`", "20990103000000_added", tomorrow],
        ["an older file name", "20990101000000_added", dayAfter],
        ["an equal file name timestamp", "20990102000000_added", dayAfter],
        ["a file name without a timestamp", "added", dayAfter],
    ])("refuses a migration with %s", (_, tag, when) => {
        addMigration(tag, when);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain(`${tag} is not newer than the newest migration on main.`);
        expect(output).toContain("rebase, delete the migration");
    });

    it("refuses a late migration sorted into its place, as the push to main sees it", () => {
        addMigration("20990101000000_late", Date.UTC(2099, 0, 1), readEntries().length - 1);
        commit();
        git("switch", "--quiet", "main");
        const before = git("rev-parse", "HEAD").trim();
        git("merge", "--quiet", "--no-ff", "--message", "merge", "late");

        const { status, output } = check(before);

        expect(status).toBe(1);
        expect(output).toContain(`20990101000000_late is not newer than the newest migration on`);
    });

    it("refuses two new migrations in the wrong order", () => {
        addMigration("20990104000000_second", Date.UTC(2099, 0, 4));
        addMigration("20990103000000_first", dayAfter);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain(
            "20990103000000_first is not newer than the migration before it in the journal."
        );
    });

    it("refuses a removed migration", () => {
        writeEntries(readEntries().slice(0, -1));
        rmSync(join(module, "drizzle/20990102000000_on_main.sql"));

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("20990102000000_on_main is on main but not here.");
    });

    it("refuses a changed journal entry", () => {
        const entries = readEntries();
        writeEntries([...entries.slice(0, -1), { ...entries.at(-1)!, when: dayAfter }]);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("20990102000000_on_main has a different journal entry on main.");
    });

    it("refuses a migration file that the journal doesn't list, and the reverse", () => {
        rmSync(join(module, "drizzle/20990102000000_on_main.sql"));
        writeFileSync(join(module, "drizzle/20990103000000_forgotten.sql"), "select 1;");

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("20990102000000_on_main is in the journal but has no .sql file.");
        expect(output).toContain("20990103000000_forgotten is not in the journal");
    });

    it("fails when it can't read the base", () => {
        expect(check("no-such-commit").status).not.toBe(0);
    });
});

describe("schema and migrations", () => {
    it("accepts a generated migration and leaves the working tree alone", () => {
        editSchema(NEW_COLUMN, `${NEW_COLUMN} motto: text("motto"),`);
        execFileSync(
            join(module, "node_modules/.bin/drizzle-kit"),
            ["generate", "--name", "add_motto"],
            { cwd: module, ...PROCESS_LIMIT }
        );
        const status = git("status", "--porcelain", "--untracked-files=all");
        expect(status).toContain("_add_motto.sql");

        expect(check()).toEqual({ status: 0, output: expect.stringContaining("in order") });
        expect(git("status", "--porcelain", "--untracked-files=all")).toBe(status);
    });

    it("refuses a schema change without a migration and shows it", () => {
        editSchema(NEW_COLUMN, `${NEW_COLUMN} motto: text("motto"),`);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("schema.ts has changes without a migration:");
        expect(output).toContain(`ADD COLUMN "motto" text`);
        expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
    });

    it("fails instead of waiting when drizzle-kit asks about a rename", () => {
        editSchema(NEW_COLUMN, `title: text("title").notNull(),`);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("could not compare schema.ts with the migrations");
        expect(output).toContain("Interactive prompts require a TTY");
    });

    it("fails when drizzle-kit fails", () => {
        appendFileSync(join(module, "dist/schema.js"), `\nthrow new Error("broken schema");\n`);

        const { status, output } = check();

        expect(status).toBe(1);
        expect(output).toContain("broken schema");
    });
});
