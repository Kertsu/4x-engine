/** Postgres' SQLSTATE for a unique_violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * The constraint of a Postgres unique_violation, possibly wrapped by Drizzle in `cause`: its name,
 * "" when Postgres didn't name it, or null when `error` is not a unique_violation.
 */
export function uniqueViolation(error: unknown): string | null {
    for (let current = error; current instanceof Error; current = current.cause) {
        if ("code" in current && current.code === UNIQUE_VIOLATION) {
            return "constraint" in current ? String(current.constraint) : "";
        }
    }

    return null;
}
