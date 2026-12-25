import { defineErrors } from "../shared/domain-error.js";

/**
 * A retired entry (`retired: true` in the pack) stays in the pack for good, but the game no
 * longer offers it: nothing new starts with it, and what a base owns, runs or has earned of it
 * keeps working. Live content may not depend on it (see `findRetiredReferences`).
 */
export const RetiredErrors = defineErrors({
    /** A building, unit, research, role, event template or commander the pack has retired. */
    RETIRED: "conflict",
});

/** Whether the pack retired `entry`; false for an entry it doesn't have. */
export function isRetired(entry: { retired?: boolean } | undefined): boolean {
    return entry?.retired === true;
}

/**
 * Throws `RETIRED` for a retired entry: nothing new may start with it.
 *
 * `kind` names it in the message, such as `building`.
 */
export function requireNotRetired(
    kind: string,
    entry: { id: string; retired?: boolean } | undefined
): void {
    if (entry && isRetired(entry)) {
        throw RetiredErrors.RETIRED(`${kind} "${entry.id}" is retired`);
    }
}
