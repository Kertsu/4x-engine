import Fastify from "fastify";
import { expect, it } from "vitest";

import { serverLogger } from "../src/log/server-logger.js";

const MARKER = "marker-7c2e";

/** Shaped as Drizzle's DrizzleQueryError, whose `query`, `params` and `cause` are enumerable. */
function failedQuery(): Error {
    const query = 'select * from "sessions" where "token_hash" = $1';
    const cause = Object.assign(new Error("canceling statement due to lock timeout"), {
        severity: "ERROR",
        code: "55P03",
        detail: MARKER,
    });

    return Object.assign(new Error(`Failed query: ${query}\nparams: ${MARKER}`), {
        query,
        params: [MARKER],
        cause,
    });
}

function recordingLogger() {
    const lines: Array<string> = [];
    const log = serverLogger({ write: (line: string) => void lines.push(line) });

    return { log, lines };
}

it("logs no value of a query, however the error is given, also through a child", () => {
    const { log, lines } = recordingLogger();
    const child = log.child({ reqId: "req-1" });

    log.error(failedQuery());
    log.error(failedQuery(), "shutdown failed");
    child.warn({ reason: "lock_limit", err: failedQuery() }, "server busy");
    child.error({ failure: failedQuery(), windowId: "w1" }, "a pass failed");
    log.error("after the message: %o", failedQuery());

    expect(lines).toHaveLength(5);
    for (const line of lines) {
        expect(line).not.toContain(MARKER);
        expect(line).not.toContain("params");
    }
    expect(JSON.parse(lines[2])).toMatchObject({
        reqId: "req-1",
        reason: "lock_limit",
        msg: "server busy",
        err: {
            message: 'Failed query: select * from "sessions" where "token_hash" = $1',
            cause: { code: "55P03", message: "Postgres error (SQLSTATE 55P03)" },
        },
    });
    expect(JSON.parse(lines[3])).toMatchObject({
        windowId: "w1",
        failure: { query: expect.any(String) },
    });
});

it("leaves lines without an error as they are", () => {
    const { log, lines } = recordingLogger();

    log.info({ counts: { sessions: 2 } }, "maintenance complete");

    expect(JSON.parse(lines[0])).toMatchObject({
        counts: { sessions: 2 },
        msg: "maintenance complete",
    });
});

it("logs no value of a query from an error further down", () => {
    const { log, lines } = recordingLogger();

    log.error({ failedWindows: [{ windowId: "w1", error: failedQuery() }] }, "freeze failed");
    log.error(
        { err: Object.assign(new Error("a pass failed"), { failures: [failedQuery()] }) },
        "pass failed"
    );
    log.error({ err: Object.assign(new Error("some failed"), { errors: [failedQuery()] }) });
    log.error({ deep: [[{ inside: { error: failedQuery() } }]] }, "deep");

    expect(lines).toHaveLength(4);
    for (const line of lines) {
        expect(line).not.toContain(MARKER);
        expect(line).not.toContain("params");
        expect(line).toContain('select * from \\"sessions\\" where \\"token_hash\\" = $1');
    }
    expect(JSON.parse(lines[0])).toMatchObject({ failedWindows: [{ windowId: "w1" }] });
});

it("logs no value of a query bound to a child, nor to its children", () => {
    const { log, lines } = recordingLogger();

    const child = log.child({ err: failedQuery(), loop: "maintenance" });
    child.error("the pass failed");
    child.child({ failures: [failedQuery()] }).warn("again");

    expect(lines).toHaveLength(2);
    for (const line of lines) {
        expect(line).not.toContain(MARKER);
        expect(line).not.toContain("params");
    }
    expect(JSON.parse(lines[0])).toMatchObject({
        loop: "maintenance",
        msg: "the pass failed",
        err: { cause: { code: "55P03" } },
    });
});

/** An error with an own field `key` whose getter throws, with the marker as its message. */
function throwing(error: Error, key: string): Error {
    return Object.defineProperty(error, key, {
        enumerable: true,
        get: () => {
            throw new Error(MARKER);
        },
    });
}

it("writes a placeholder, and throws nothing, when reading the error throws", () => {
    const { log, lines } = recordingLogger();
    expect(() =>
        log.error({ err: throwing(new Error("a pass failed"), "extra") }, "the pass failed")
    ).not.toThrow();
    expect(() => log.error(throwing(failedQuery(), "name"))).not.toThrow();
    expect(() =>
        log.child({ err: throwing(new TypeError("bound"), "extra") }).warn("bound")
    ).not.toThrow();

    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
        { unreadable: "Error", msg: "the pass failed" },
        { unreadable: "Error", msg: "a log line whose error couldn't be read" },
        { unreadable: "TypeError", msg: "bound" },
    ]);
    for (const line of lines) {
        expect(line).not.toContain(MARKER);
        expect(line).not.toContain("params");
    }
});

/** A live ticket as a client sends it: a payload and its signature in base64url. */
const TICKET = "Zm9vYmFyLXRpY2tldC1zZWNyZXQ.tMDEyMzQ1Njc4OWFi";

it("hides every live ticket, together with the values of a query", () => {
    const { log, lines } = recordingLogger();
    const request = log.child({ reqId: "req-1" });

    request.info({ req: { method: "GET", url: `/live?baseId=b&ticket=${TICKET}` } }, "incoming");
    log.child({ url: `/live?ticket=${TICKET}&baseId=b` }).warn("bound");
    log.info(`Route GET:/nowhere?ticket=${TICKET} not found`);
    // A redeem that failed: its hash is a value, and the URL is in another error's message.
    const redeem = Object.assign(failedQuery(), { url: `/live?ticket=${TICKET}` });
    request.warn({ err: redeem }, `couldn't open /live?ticket=${TICKET}`);
    request.error(new Error(`upgrade of /live?ticket=${TICKET} failed`));
    // Every spelling Fastify reads as the same key, and repeated.
    log.info(`Route GET:/live?%74icket=${TICKET}&TICKET=${TICKET}&Ti%63KeT=${TICKET} not found`);
    log.info({ url: `/live?ticket=${TICKET}&ticket=${TICKET}#ticket` }, "twice");
    log.info({ url: `/live#ticket=${TICKET}` }, "behind a hash");

    expect(lines).toHaveLength(8);
    for (const line of lines) {
        expect(line).not.toContain(TICKET);
        expect(line).not.toContain(MARKER);
        expect(line).toContain("=[hidden]");
    }
    expect(JSON.parse(lines[0])).toMatchObject({
        reqId: "req-1",
        req: { url: "/live?baseId=b&ticket=[hidden]" },
    });
});

it("hides the ticket of a request in Fastify's own lines", async () => {
    const { log, lines } = recordingLogger();
    const app = Fastify({ loggerInstance: log });

    const answer = await app.inject({ url: `/nowhere?ticket=${TICKET}&baseId=b` });
    await app.close();

    expect(answer.statusCode).toBe(404);
    expect(lines.join("\n")).toContain("/nowhere?ticket=[hidden]&baseId=b");
    expect(lines.some((line) => line.includes("not found"))).toBe(true);
    for (const line of lines) {
        expect(line).not.toContain(TICKET);
    }
});

it("leaves other parameters, and a key that only looks like the ticket's, as they are", () => {
    const { log, lines } = recordingLogger();

    log.info("/live?baseId=b&tickets=1&myticket=2&ticket%=3&%zzticket=4");

    expect(JSON.parse(lines[0])).toMatchObject({
        msg: "/live?baseId=b&tickets=1&myticket=2&ticket%=3&%zzticket=4",
    });
});
