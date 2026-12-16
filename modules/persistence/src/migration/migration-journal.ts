import { readFileSync } from "node:fs";
import { join } from "node:path";

/** One migration in Drizzle's journal: `tag` is its file name, `when` the time Drizzle orders by. */
export type JournalEntry = { when: number; tag: string };

export const JOURNAL_FILE = "meta/_journal.json";

export function readJournal(migrationsFolder: string): Array<JournalEntry> {
    return parseJournal(readFileSync(join(migrationsFolder, JOURNAL_FILE), "utf8"));
}

export function parseJournal(json: string): Array<JournalEntry> {
    const journal: { entries: Array<JournalEntry> } = JSON.parse(json);
    return journal.entries;
}
