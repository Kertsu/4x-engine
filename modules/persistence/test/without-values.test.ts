import { inspect } from "node:util";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";
import { describe, expect, it } from "vitest";

import { withoutValues } from "../src/error/without-values.js";

/** A value no copy may hold, in any of its fields, its message or its stack. */
const MARKER = "marker-1f3a";

const INSERT = 'insert into "chat_messages" ("text", "base_id") values ($1, $2)';

/** An error of Postgres as pg gives it, with the fields of the message it parsed. */
function postgresError(message: string, fields: Record<string, string>): DatabaseError {
    return Object.assign(new DatabaseError(message, message.length, "error"), {
        severity: "ERROR",
        ...fields,
    });
}

/** A failed query as Drizzle throws it: the SQL, its values, and Postgres' error as the cause. */
function failedQuery(cause: Error): DrizzleQueryError {
    return new DrizzleQueryError(INSERT, [`hello ${MARKER}\n    at evil (${MARKER})`, "b1"], cause);
}

/** Everything a log line can show of `error`: its own fields and those of what it holds. */
function everything(error: unknown, seen = new Set<unknown>()): string {
    if (!(error instanceof Error) || seen.has(error)) {
        return String(error);
    }

    seen.add(error);
    const fields = Object.getOwnPropertyNames(error).map((key) => {
        const value: unknown = Reflect.get(error, key);
        if (Array.isArray(value)) {
            return value.map((each) => everything(each, seen)).join("\n");
        }

        return value instanceof Error
            ? everything(value, seen)
            : `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`;
    });

    return fields.join("\n");
}

const busy = () => postgresError("canceling statement due to statement timeout", { code: "57014" });

/** All that a log line can show of `value`, and the hidden fields too. */
const shown = (value: unknown) => inspect(value, { depth: null, showHidden: true });

describe("withoutValues", () => {
    it("keeps the SQL, its stack and Postgres' code, but not the values or their message", () => {
        const original = failedQuery(busy());
        expect(everything(original)).toContain(MARKER);

        const copy = withoutValues(original);

        expect(everything(copy)).not.toContain(MARKER);
        expect(copy).toBeInstanceOf(DrizzleQueryError);
        expect(copy).toMatchObject({ message: `Failed query: ${INSERT}`, query: INSERT });
        expect(copy).not.toHaveProperty("params");
        const { stack, cause } = copy;
        expect(stack).toMatch(new RegExp(`^Error: Failed query: insert into .*\\n {4}at `));
        expect(stack).toContain("without-values.test.ts");
        expect(cause).toBeInstanceOf(DatabaseError);
        expect(cause).toMatchObject({
            code: "57014",
            message: "Postgres error (SQLSTATE 57014)",
        });
    });

    it("leaves out Postgres' detail, where, hint and internal query, and keeps what names things", () => {
        const constraint = postgresError(
            'new row for relation "bases" violates check constraint "bases_name_check"',
            {
                code: "23514",
                table: "bases",
                schema: "public",
                constraint: "bases_name_check",
                detail: `Failing row contains (b1, ${MARKER}).`,
                where: `SQL statement "select '${MARKER}'"`,
                hint: MARKER,
                internalQuery: `select '${MARKER}'`,
            }
        );

        const copy = withoutValues(failedQuery(constraint));

        expect(everything(copy)).not.toContain(MARKER);
        expect(copy.cause).toMatchObject({
            code: "23514",
            table: "bases",
            schema: "public",
            constraint: "bases_name_check",
            message: "Postgres error (SQLSTATE 23514)",
        });
    });

    it("replaces Postgres' primary message regardless of SQLSTATE class", () => {
        for (const [code, message] of [
            ["22P02", `invalid input syntax for type uuid: "${MARKER}"`],
            ["P0001", `told to fail: ${MARKER}`],
            ["42P01", `database message with marker ${MARKER}`],
        ]) {
            const original = postgresError(message, { code });
            const copy = withoutValues(original);

            expect(everything(copy)).not.toContain(MARKER);
            expect(everything(original)).toContain(MARKER);
            expect(copy).toMatchObject({ code, message: `Postgres error (SQLSTATE ${code})` });
            expect(copy.stack).toContain("without-values.test.ts");
        }
    });

    it("cleans every error of a cause chain, an AggregateError and the fields of another", () => {
        const wrapped = new Error("the work failed", { cause: failedQuery(busy()) });
        const aggregate = new AggregateError([failedQuery(busy()), wrapped], "both failed");
        const holder = Object.assign(new Error("a pass failed"), {
            failure: failedQuery(busy()),
            windowId: "w1",
        });

        for (const error of [wrapped, aggregate, holder]) {
            expect(everything(error)).toContain(MARKER);
            const copy = withoutValues(error);

            expect(everything(copy)).not.toContain(MARKER);
            expect(everything(copy)).toContain("code=57014");
            expect(everything(copy)).toContain(INSERT);
        }
        const copy = withoutValues(aggregate);
        expect(copy).toBeInstanceOf(AggregateError);
        expect(Reflect.get(copy, "errors")).toHaveLength(2);
        expect(withoutValues(holder)).toMatchObject({ windowId: "w1", message: "a pass failed" });
    });

    it("keeps only the new message of a stack that doesn't start with the old one", () => {
        const error = failedQuery(busy());
        error.stack = `Error: taken with ${MARKER}\n    at run (${error.message})`;

        expect(withoutValues(error).stack).toBe(`Error: Failed query: ${INSERT}`);
    });

    it("leaves other errors as they were, and anything else than an error alone", () => {
        const plain = new Error("connection terminated unexpectedly");
        const copy = withoutValues(plain);

        expect(copy.message).toBe(plain.message);
        expect(copy.stack).toBe(plain.stack);
        expect(withoutValues("text")).toBe("text");
        const looped: Error = new Error("loops");
        looped.cause = looped;
        const loopedCopy = withoutValues(looped);
        expect(loopedCopy.cause).toBe(loopedCopy);
    });

    describe("finds errors at any depth", () => {
        const shapes: Record<string, () => unknown> = {
            "in an array in a plain object": () => ({
                failedWindows: [{ windowId: "w1", error: failedQuery(busy()) }],
            }),
            "in an array as a field of another error": () =>
                Object.assign(new Error("a pass failed"), { failures: [failedQuery(busy())] }),
            "in `errors` of an error that isn't an AggregateError": () =>
                Object.assign(new Error("some failed"), { errors: [failedQuery(busy())] }),
            "in an object without a prototype": () => ({
                __proto__: null,
                err: failedQuery(busy()),
            }),
            "deep down": () => [[{ a: { b: [{ c: failedQuery(busy()) }] } }]],
        };

        it.each(Object.entries(shapes))("%s", (_name, shape) => {
            const original = shape();
            const before = shown(original);
            expect(before).toContain(MARKER);

            const copy = withoutValues(original);

            expect(shown(copy)).not.toContain(MARKER);
            expect(shown(copy)).toContain("57014");
            expect(shown(copy)).toContain("Failed query: insert into");
            expect(shown(original)).toBe(before);
        });

        it("keeps a cycle as a cycle", () => {
            const pass: Record<string, unknown> = { error: failedQuery(busy()) };
            pass.self = pass;
            const list: Array<unknown> = [pass];
            list.push(list);

            const copy = withoutValues(list);

            expect(shown(copy)).not.toContain(MARKER);
            const first: unknown = Reflect.get(Object(copy), 0);
            expect(Reflect.get(Object(first), "self")).toBe(first);
            expect(Reflect.get(Object(copy), 1)).toBe(copy);
            expect(pass.self).toBe(pass);
        });

        it("returns a value without an error as it is, without copying it", () => {
            const line = { counts: { sessions: 2 }, ids: ["a", "b"], at: new Date(0) };
            const looped: Record<string, unknown> = { line };
            looped.self = looped;

            expect(withoutValues(line)).toBe(line);
            expect(withoutValues(looped)).toBe(looped);
        });
    });
});
