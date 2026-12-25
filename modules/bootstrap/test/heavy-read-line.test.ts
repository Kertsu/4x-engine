import { expect, it, vi } from "vitest";

import { HeavyReadLine, heavyReadPlaces } from "../src/heavy-read/heavy-read-line.js";
import { Slots } from "../src/shared/slots.js";

/** Longer than any test. */
const FOREVER_MS = 60_000;

/** Reads that go on until they are told to end, and the names of those that started. */
function heldReads(line: HeavyReadLine) {
    const started: Array<string> = [];
    const ends = new Map<string, () => void>();

    return {
        started,
        read: (name: string) =>
            line.inTurn(() => {
                started.push(name);
                return new Promise<string>((resolve) => ends.set(name, () => resolve(name)));
            }),
        end: (name: string) => ends.get(name)?.(),
    };
}

it("leaves at least half of the connections for other requests, after two for background work", () => {
    const places = [1, 2, 3, 4, 5, 6, 10, 20].map((size) => [size, heavyReadPlaces(size)]);

    expect(places).toEqual([
        [1, 0],
        [2, 0],
        // None of its own: they take turns with the background work.
        [3, 0],
        [4, 1],
        [5, 1],
        [6, 2],
        [10, 4],
        [20, 9],
    ]);
});

it("starts those in line in the order they came, each once a place is free", async () => {
    const { started, read, end } = heldReads(new HeavyReadLine(new Slots(2), FOREVER_MS));
    const reads = ["a", "b", "c", "d", "e"].map(read);
    await vi.waitFor(() => expect(started).toEqual(["a", "b"]));

    end("b");
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]));
    end("a");
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c", "d"]));
    end("c");
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c", "d", "e"]));
    end("d");
    end("e");

    expect(await Promise.all(reads)).toEqual(["a", "b", "c", "d", "e"]);
});

it("gives the place of a read that failed to the next", async () => {
    const line = new HeavyReadLine(new Slots(1), FOREVER_MS);

    const failing = line.inTurn(() => Promise.reject(new Error("failed")));
    const next = line.inTurn(async () => "next");

    await expect(failing).rejects.toThrow("failed");
    await expect(next).resolves.toBe("next");
});

it("refuses one that waited too long, never starts it, and stops no read that has its place", async () => {
    const { started, read, end } = heldReads(new HeavyReadLine(new Slots(1), 10));
    const running = read("running");

    await expect(read("late")).rejects.toMatchObject({
        code: "SERVER_BUSY",
        reason: "heavy_read_limit",
    });

    end("running");
    await expect(running).resolves.toBe("running");
    const next = read("next");
    await vi.waitFor(() => expect(started).toEqual(["running", "next"]));
    end("next");
    await next;
});
