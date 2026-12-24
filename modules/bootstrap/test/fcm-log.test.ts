import { addSeconds } from "@4x-engine/core";
import { pino } from "pino";
import { expect, it } from "vitest";

import { fcmLog } from "../src/notification/fcm-log.js";

const START = new Date("2026-01-01T00:00:00Z");

function start() {
    const lines: Array<Record<string, unknown>> = [];
    const log = pino(
        { base: null, timestamp: false },
        { write: (line: string) => lines.push(JSON.parse(line)) }
    );
    const time = { now: START };
    const report = fcmLog(() => log, { now: () => time.now });
    const reasons = () => lines.map(({ msg: _msg, level: _level, ...fields }) => fields);

    return { time, report, reasons };
}

it("logs each reason once an hour while pushes fail, with how often", () => {
    const { time, report, reasons } = start();

    for (let minute = 0; minute <= 120; minute += 1) {
        time.now = addSeconds(START, minute * 60);
        report({ reason: "UNAVAILABLE" });
    }
    report({ reason: "INVALID_ARGUMENT", type: "job.done" });
    report({ reason: "INVALID_ARGUMENT", type: "attack.incoming" });

    expect(reasons()).toEqual([
        { reason: "UNAVAILABLE", count: 1 },
        { reason: "UNAVAILABLE", count: 60 },
        { reason: "UNAVAILABLE", count: 60 },
        { reason: "INVALID_ARGUMENT", type: "job.done", count: 1 },
        { reason: "INVALID_ARGUMENT", type: "attack.incoming", count: 1 },
    ]);
});

it("logs again when its clock was ahead and is put right", () => {
    const { time, report, reasons } = start();
    time.now = addSeconds(START, 86_400);
    report({ reason: "TIMEOUT" });
    time.now = START;
    report({ reason: "TIMEOUT" });

    expect(reasons()).toHaveLength(2);
});
