import Fastify from "fastify";
import { expect, it, vi } from "vitest";

import { freezeLog } from "../src/event/freeze-log.js";

const empty = {
    frozenWindows: 0,
    waitingWindows: 0,
    newFailures: [],
    refundWaits: [],
    skippedBases: [],
    failedWindows: [],
    swept: false,
    missingTemplates: [],
};

it("logs a window that keeps failing once, and again only when the reason changes", () => {
    const { log } = Fastify();
    const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    const logPass = freezeLog(log);
    const failing = { windowId: "w", error: new Error("broken") };

    for (let pass = 0; pass < 100; pass++) {
        logPass({ ...empty, failedWindows: [failing] });
    }
    expect(error).toHaveBeenCalledTimes(1);

    logPass({ ...empty, failedWindows: [{ windowId: "w", error: new Error("other") }] });
    expect(error).toHaveBeenCalledTimes(2);
    // Once it works, a new failure is news again.
    logPass({ ...empty, frozenWindows: 1 });
    logPass({ ...empty, failedWindows: [failing] });
    expect(error).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenCalledTimes(1);

    for (let pass = 0; pass < 10; pass++) {
        logPass({ ...empty, failedWindows: [failing], reconcileError: new Error("provider") });
    }
    expect(error).toHaveBeenCalledTimes(4);
});

it("warns of a refund that a window waits for when it first meets it", () => {
    const { log } = Fastify();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const logPass = freezeLog(log);
    const waits = ["a", "b"].map((baseId) => ({ windowId: "w", baseId, error: new Error("held") }));

    for (let pass = 0; pass < 10; pass++) {
        logPass({ ...empty, waitingWindows: 1, refundWaits: waits });
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
        { err: waits[1].error, windowId: "w", baseId: "b" },
        expect.stringContaining("waits for a refund")
    );

    // Refunded, then another one waits: news again.
    logPass(empty);
    logPass({ ...empty, waitingWindows: 1, refundWaits: waits.slice(0, 1) });
    expect(warn).toHaveBeenCalledTimes(3);
});

it("logs nothing for a pass that met nothing new", () => {
    const { log } = Fastify();
    const levels = ["info", "warn", "error"] as const;
    const calls = levels.map((level) => vi.spyOn(log, level).mockImplementation(() => undefined));

    freezeLog(log)({ ...empty, waitingWindows: 3 });

    for (const call of calls) {
        expect(call).not.toHaveBeenCalled();
    }
});

it("warns of a window that waits for its template when a sweep first finds it", () => {
    const { log } = Fastify();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const logPass = freezeLog(log);
    const missing = [{ windowId: "w", templateId: "race" }];

    for (let pass = 0; pass < 10; pass++) {
        logPass({ ...empty, swept: true, missingTemplates: missing });
        // Passes between sweeps don't look, so they change nothing.
        logPass(empty);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
        { windowId: "w", templateId: "race" },
        "an event ranking waits for its template to be back in the pack"
    );

    // Back, then missing again: news again.
    logPass({ ...empty, swept: true });
    logPass({ ...empty, swept: true, missingTemplates: missing });
    expect(warn).toHaveBeenCalledTimes(2);
});
