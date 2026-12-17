/**
 * The fields of a Postgres error that name things rather than hold values. Left out are `detail`
 * (`Key (name)=(…) already exists`, a whole failing row), `where` and `internalQuery` (the
 * statement of a function, with its values), and `hint`.
 */
const POSTGRES_FIELDS = [
    "severity",
    "code",
    "schema",
    "table",
    "column",
    "dataType",
    "constraint",
    "routine",
    "position",
] as const;

/**
 * The SQLSTATE classes whose messages name things but hold no value: connections (08), integrity
 * constraints (23), transactions (25, 40), syntax and access (42), resources (53), prerequisites
 * (55), operator intervention (57) and system errors (58). Other messages may quote a value, as
 * `invalid input syntax for type uuid: "…"` (22) or the text of a `raise` (P0) does.
 */
const PLAIN_MESSAGE_CLASSES: ReadonlySet<string> = new Set([
    "08",
    "23",
    "25",
    "40",
    "42",
    "53",
    "55",
    "57",
    "58",
]);

/** Drizzle's `DrizzleQueryError`: the SQL with its placeholders, and the values of them. */
type QueryError = Error & { query: string; params: unknown };

/** An error of Postgres itself, from pg. */
type PostgresError = Error & { severity: string; code: string };

/**
 * A copy of `value` that holds no value of a query, for a log line: Drizzle puts the parameters in
 * its message and in `params`, and Postgres the row of a failed constraint in `detail`. Every error
 * in it is copied the same way, wherever it is: in an array or a plain object at any depth, in
 * another error's `cause`, `errors` or fields. Each error's stack loses the message it repeats.
 * What tells one failure from another stays: the class of each error, the SQL with its
 * placeholders, Postgres' code, constraint, table and column, the stack, and the message of any
 * other error. A value that holds no error, or only inside other objects (a Map, a class), is
 * returned as it is, without a copy; the original is never changed. Cycles are kept as cycles.
 */
export function withoutValues(value: Error): Error;
export function withoutValues(value: unknown): unknown;
export function withoutValues(value: unknown): unknown {
    return holdsError(value, new Set()) ? copyWithoutValues(value, new Map()) : value;
}

/** Whether `value` is an error, or an array or a plain object with one somewhere inside. */
function holdsError(value: unknown, seen: Set<object>): boolean {
    if (value instanceof Error) {
        return true;
    }
    if (!isContainer(value) || seen.has(value)) {
        return false;
    }

    seen.add(value);
    return Object.values(value).some((each) => holdsError(each, seen));
}

/** Arrays and plain objects, which are walked; anything else is kept as it is. */
function isContainer(value: unknown): value is object {
    if (Array.isArray(value)) {
        return true;
    }
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/** `value` with each error in it copied without values. `copies` maps each original to its copy. */
function copyWithoutValues(value: unknown, copies: Map<object, unknown>): unknown {
    if (!(value instanceof Error) && !isContainer(value)) {
        return value;
    }
    if (copies.has(value)) {
        return copies.get(value);
    }
    if (!(value instanceof Error)) {
        const copy: Record<string, unknown> | Array<unknown> = Array.isArray(value) ? [] : {};
        copies.set(value, copy);
        for (const [key, each] of Object.entries(value)) {
            define(copy, key, copyWithoutValues(each, copies), true);
        }

        return copy;
    }

    // Of the same class, so a log line still says DrizzleQueryError or DatabaseError.
    const error = value;
    const copy = new Error();
    Object.setPrototypeOf(copy, Reflect.getPrototypeOf(error));
    copies.set(error, copy);
    const message = messageOf(error);
    define(copy, "name", error.name, false);
    define(copy, "message", message, false);
    define(copy, "stack", stackOf(error, message), false);
    if (isPostgresError(error)) {
        for (const field of POSTGRES_FIELDS) {
            const fieldValue: unknown = Reflect.get(error, field);
            if (fieldValue !== undefined) {
                define(copy, field, fieldValue, true);
            }
        }
    } else if (isQueryError(error)) {
        define(copy, "query", error.query, true);
    } else {
        for (const [key, fieldValue] of Object.entries(error)) {
            if (key !== "cause" && !(key === "errors" && error instanceof AggregateError)) {
                define(copy, key, copyWithoutValues(fieldValue, copies), true);
            }
        }
    }
    if (error.cause !== undefined) {
        define(copy, "cause", copyWithoutValues(error.cause, copies), false);
    }
    if (error instanceof AggregateError) {
        define(copy, "errors", copyWithoutValues(error.errors, copies), false);
    }

    return copy;
}

function messageOf(error: Error): string {
    if (isQueryError(error)) {
        return `Failed query: ${error.query}`;
    }
    if (isPostgresError(error) && !PLAIN_MESSAGE_CLASSES.has(error.code.slice(0, 2))) {
        return `a message that may hold values (SQLSTATE ${error.code})`;
    }

    return error.message;
}

/**
 * The stack with `message` in place of the message it starts with. A stack that doesn't start with
 * that message can't be told apart from a value, so only the new message is left of it.
 */
function stackOf(error: Error, message: string): string | undefined {
    const { stack } = error;
    if (stack === undefined || message === error.message) {
        return stack;
    }

    // The header names the class as it was when the stack was taken: `Error: `.
    const start = stack.indexOf(error.message);
    const header = stack.slice(0, start);
    if (start === -1 || header.includes("\n")) {
        return `${error.name}: ${message}`;
    }

    return `${header}${message}${stack.slice(start + error.message.length)}`;
}

function isQueryError(error: Error): error is QueryError {
    return "params" in error && "query" in error && typeof error.query === "string";
}

function isPostgresError(error: Error): error is PostgresError {
    return (
        "severity" in error &&
        typeof error.severity === "string" &&
        "code" in error &&
        typeof error.code === "string"
    );
}

/**
 * As `Error` holds its own: `message`, `stack` and `cause` don't show up in `Object.entries`. Also
 * safe for a key such as `__proto__`.
 */
function define(target: object, key: string, value: unknown, enumerable: boolean) {
    Object.defineProperty(target, key, { value, enumerable, writable: true, configurable: true });
}
