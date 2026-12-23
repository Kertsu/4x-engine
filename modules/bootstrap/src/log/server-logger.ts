import { withoutValues } from "@4x-engine/persistence";
import type { FastifyBaseLogger } from "fastify";
import { pino, type DestinationStream } from "pino";

import { hideTickets } from "./live-tickets.js";

/** The message of a line that names none of its own. */
const UNREADABLE_LINE = "a log line whose error couldn't be read";

/**
 * The server's only logger: Fastify's and its requests', the loops', the after-commit work's, the
 * boot's and the shutdown's. No line of it holds a value of a query: every error in a call, and in
 * the fields a child is made with, is replaced with a copy without them (see `withoutValues`),
 * wherever it is in an argument: the argument itself, a field such as `err`, or deeper in arrays
 * and plain objects. Its children, such as a request's logger, do the same. No line holds a live
 * ticket either: `ticket=` in a URL, a message or any field is written as `ticket=[hidden]`.
 *
 * Logging never throws. When reading what was logged throws, such as a getter of an error, the
 * line is written all the same, as a placeholder: the class of the error it logged and its
 * message, and nothing else.
 */
export function serverLogger(destination?: DestinationStream): FastifyBaseLogger {
    const logger = pino(
        {
            // Each cause a field of its own, so its code and constraint aren't lost in the message.
            serializers: { err: pino.stdSerializers.errWithCause },
            hooks: {
                logMethod(input, method) {
                    Reflect.apply(method, this, partsWithoutValues(input));
                },
                // On the line as written, so that also what serializers, Fastify's messages and
                // a child's fields put there holds no live ticket.
                streamWrite: hideTickets,
            },
        },
        destination
    );
    // Pino writes the fields of a child when it makes it, past the hook. A child is made from its
    // parent's prototype chain, so its own children get this `child` too.
    const makeChild: unknown = Reflect.get(logger, "child");
    if (typeof makeChild !== "function") {
        throw new Error("pino's logger has no child method");
    }
    Object.defineProperty(logger, "child", {
        value(this: unknown, bindings: unknown, ...options: Array<unknown>): unknown {
            return Reflect.apply(makeChild, this, [bindingsWithoutValues(bindings), ...options]);
        },
        writable: true,
        configurable: true,
    });

    return logger;
}

/** The arguments of a log call without values, or a placeholder if they can't be read. */
function partsWithoutValues(input: Array<unknown>): Array<unknown> {
    try {
        return input.map((part) => withoutValues(part));
    } catch {
        const message = input.find((part) => typeof part === "string") ?? UNREADABLE_LINE;
        return [{ unreadable: classOfLogged(input) }, message];
    }
}

function bindingsWithoutValues(bindings: unknown): unknown {
    try {
        return withoutValues(bindings);
    } catch {
        return { unreadable: classOfLogged([bindings]) };
    }
}

/**
 * The class of the first error in `input`, as an argument or a field of one, or "unknown" when
 * reading that throws too.
 */
function classOfLogged(input: Array<unknown>): string {
    for (const part of input) {
        try {
            const error =
                part instanceof Error
                    ? part
                    : typeof part === "object" && part !== null
                      ? Object.values(part).find((value) => value instanceof Error)
                      : undefined;
            if (error instanceof Error) {
                return error.constructor.name;
            }
        } catch {
            // Reading it threw as well: try the next argument.
        }
    }

    return "unknown";
}
