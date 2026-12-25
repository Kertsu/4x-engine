import { defineErrors, type NotingUnitOfWork, type Repositories, type Work } from "@4x-engine/core";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { startLoop } from "../src/background/background-loop.js";
import { oneAtATime, queue } from "../src/background/one-at-a-time.js";
import { refuseWork } from "../src/background/refuse-work.js";
import { WorkPause } from "../src/background/work-pause.js";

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
    const { signal } = new AbortController();
    const stop = startLoop(
        log,
        { name: "freezing", intervalMs: 1000, stopping: () => signal },
        pass
    );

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
        { name: "freezing", intervalMs: 1000, stopping: () => stopping.signal },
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
        { name: "freezing", intervalMs: 1000, stopping: () => stopping.signal },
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

it("skips its passes without a word during a pause, and goes on after it", async () => {
    const { log, error, info } = recordingLog();
    const { pass, ends } = heldPasses();
    const pause = new WorkPause(new AbortController().signal);
    const reason = defineErrors({ SOMETHING_ELSE: "unavailable" }).SOMETHING_ELSE();
    const options = { name: "freezing", intervalMs: 1000, stopping: pause.signal };
    const stop = startLoop(log, options, pass);
    await vi.advanceTimersByTimeAsync(1000);
    const cutShort = pause.signal();

    pause.pause(reason);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cutShort.reason).toBe(reason);

    // The pass that the pause cut short still runs: no other beside it, and it stays cut short.
    pause.resume();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(cutShort.aborted).toBe(true);
    ends[0].reject(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(info.mock.calls).toEqual([[{ loop: "freezing" }, "freezing stopped (SOMETHING_ELSE)"]]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(pass).toHaveBeenCalledTimes(2);
    ends[1].resolve();
    await vi.advanceTimersByTimeAsync(0);

    pause.pause(reason);
    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    await stop();
});

it("stays stopped for good after a pause, and says what stopped it by then", async () => {
    const { log, error, info } = recordingLog();
    const { pass, ends } = heldPasses();
    const errors = defineErrors({ FOR_A_WHILE: "unavailable", FOR_GOOD: "unavailable" });
    const halted = new AbortController();
    const pause = new WorkPause(halted.signal);
    const options = { name: "freezing", intervalMs: 1000, stopping: pause.signal };
    const stop = startLoop(log, options, pass);
    await vi.advanceTimersByTimeAsync(1000);

    pause.pause(errors.FOR_A_WHILE());
    halted.abort(errors.FOR_GOOD());
    pause.resume();
    ends[0].reject(halted.signal.reason);
    await vi.advanceTimersByTimeAsync(5000);

    expect(pause.signal().reason).toBe(halted.signal.reason);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith({ loop: "freezing" }, "freezing stopped (FOR_GOOD)");
    await stop();
});

it("refuses after a pause what was asked for before its end, however long it waited", async () => {
    const pause = new WorkPause(new AbortController().signal);
    const reason = new Error("paused");
    // No unit here uses them.
    const repositories: Repositories = Object.create(null);
    const run = async <T>(work: Work<T>) => work(repositories);
    const database: NotingUnitOfWork = {
        run,
        runNoting: (work) => work(repositories, async () => {}),
        runWithoutWorkLock: run,
        runLong: run,
        runAlone: run,
        tryAlone: run,
    };
    const lane = refuseWork(oneAtATime(database), () => pause.reason, pause.pauseSignal);
    const held = Promise.withResolvers<string>();

    const running = lane.run(() => held.promise);
    const before = lane.runLong(async () => "before");
    await vi.advanceTimersByTimeAsync(0);
    pause.pause(reason);
    const during = lane.runAlone(async () => "during");
    pause.resume();
    const after = lane.run(async () => "after");
    held.resolve("running");

    expect(await Promise.allSettled([running, before, during, after])).toEqual([
        { status: "fulfilled", value: "running" },
        { status: "rejected", reason },
        { status: "rejected", reason },
        { status: "fulfilled", value: "after" },
    ]);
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
