import { defineErrors } from "@4x-engine/core";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { startLoop } from "../src/background/background-loop.js";
import { queue } from "../src/background/one-at-a-time.js";

beforeEach(() => vi.useFakeTimers());

afterEach(() => vi.useRealTimers());

/** A logger whose lines the test can read. */
function recordingLog() {
    const { log } = Fastify();
    const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);

    return { log, error, info };
}

/** A pass that ends only when the test lets it. */
function heldPasses() {
    const ends: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
    const pass = vi.fn(
        () => new Promise<void>((resolve, reject) => void ends.push({ resolve, reject }))
    );

    return { pass, ends };
}

it("doesn't start a pass while the last one still runs, and goes on after one fails", async () => {
    const { log, error } = recordingLog();
    const { pass, ends } = heldPasses();
    const stopping = new AbortController().signal;
    const stop = startLoop(log, { name: "freezing", intervalMs: 1000, stopping }, pass);

    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledTimes(1);

    ends[0].reject(new Error("broken"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
        { err: new Error("broken"), loop: "freezing" },
        "freezing failed"
    );

    ends[1].resolve();
    await stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
});

it("waits for the pass in progress when it stops, and says so when that pass gave up", async () => {
    const { log, error, info } = recordingLog();
    const { pass, ends } = heldPasses();
    const stopping = new AbortController();
    const stop = startLoop(
        log,
        { name: "freezing", intervalMs: 1000, stopping: stopping.signal },
        pass
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledWith(stopping.signal);

    stopping.abort(new Error("stopping"));
    let stopped = false;
    const stoppedLoop = stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);
    expect(pass).toHaveBeenCalledTimes(1);

    ends[0].reject(stopping.signal.reason);
    await stoppedLoop;
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith({ loop: "freezing" }, "freezing stopped for shutdown");
});

it("starts no pass once its signal is aborted, and names the reason when it isn't shutdown", async () => {
    const { log, error, info } = recordingLog();
    const { pass, ends } = heldPasses();
    const stopping = new AbortController();
    const stop = startLoop(
        log,
        { name: "freezing", intervalMs: 1000, stopping: stopping.signal },
        pass
    );
    await vi.advanceTimersByTimeAsync(1000);

    stopping.abort(defineErrors({ SOMETHING_ELSE: "unavailable" }).SOMETHING_ELSE());
    ends[0].reject(stopping.signal.reason);
    await vi.advanceTimersByTimeAsync(5000);

    expect(pass).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith({ loop: "freezing" }, "freezing stopped (SOMETHING_ELSE)");
    await stop();
});

it("runs the background units of work one after another", async () => {
    const started: Array<string> = [];
    const ends: Array<() => void> = [];
    const unit = (name: string) => () => {
        started.push(name);
        return new Promise<string>((resolve) => ends.push(() => resolve(name)));
    };
    const inTurn = queue();

    const first = inTurn(unit("first"));
    const failing = inTurn(() => Promise.reject(new Error("failed")));
    const third = inTurn(unit("third"));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["first"]);

    ends[0]();
    await expect(first).resolves.toBe("first");
    await expect(failing).rejects.toThrow("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(["first", "third"]);

    ends[1]();
    await expect(third).resolves.toBe("third");
});
