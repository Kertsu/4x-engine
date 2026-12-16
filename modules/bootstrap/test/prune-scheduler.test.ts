import type { MaintenanceService } from "@4x-engine/application";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { schedulePruning } from "../src/maintenance/prune-scheduler.js";

beforeEach(() => vi.useFakeTimers());

afterEach(() => vi.useRealTimers());

it("doesn't start a pass while the last one still runs, and goes on after one fails", async () => {
    const { log } = Fastify();
    const passes: Array<() => void> = [];
    const run = vi.fn<MaintenanceService["run"]>(
        () => new Promise((_resolve, reject) => passes.push(() => reject(new Error("failed"))))
    );
    const stopping = new AbortController().signal;
    const stop = schedulePruning(log, { run }, { intervalMs: 1000, marginMs: 0, stopping });

    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);

    passes[0]();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);

    passes[1]();
    await stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(2);
});
