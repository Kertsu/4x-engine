import { addSeconds } from "@4x-engine/core";
import {
    activatePack,
    DEFAULT_DATABASE_LIMITS,
    openActivePackCheck,
    requireRightClock,
    runMigrations,
    schema,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { loadPack } from "../src/app.js";
import { fixturePack } from "./content-packs.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000 });

const DAY = 86_400;

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/**
 * A clock ahead of the real one, which is the database's too in a test, by these seconds: one for
 * each time it is read, and the last one from then on.
 */
function clockAhead(...seconds: Array<number>) {
    const now = vi.fn(() => addSeconds(new Date(), seconds[0]));
    const read = () => {
        const time = now();
        if (seconds.length > 1) {
            seconds.shift();
        }
        return time;
    };

    return { limit: { clock: { now: read }, maxDifferenceMs: 5000 }, now };
}

it("takes a clock near the database's, whatever time zone and date style that has", async () => {
    const url = await postgres.createDatabase();
    const setup = connectForTest(url);
    await setup.execute(
        `alter database ${new URL(url).pathname.slice(1)} set datestyle to 'German, DMY'`
    );
    await setup.execute(
        `alter database ${new URL(url).pathname.slice(1)} set timezone to 'Asia/Kolkata'`
    );
    const database = connectForTest(url);

    await requireRightClock(database, clockAhead(0).limit);
    await requireRightClock(database, clockAhead(3).limit);
    await requireRightClock(database, clockAhead(-3).limit);
    await expect(requireRightClock(database, clockAhead(7).limit)).rejects.toMatchObject({
        code: "CLOCK_WRONG",
        message: expect.stringMatching(/^this server's clock is [\d.]+ seconds ahead of/),
    });
    await expect(requireRightClock(database, clockAhead(-DAY).limit)).rejects.toMatchObject({
        code: "CLOCK_WRONG",
        message: expect.stringMatching(/^this server's clock is [\d.]+ seconds behind/),
    });
});

it("asks again after an answer too slow to tell, three times at most", async () => {
    const database = connectForTest(await postgres.createDatabase());

    // 20 seconds pass between the first question and its answer.
    const once = clockAhead(-20, 0);
    await requireRightClock(database, once.limit);
    expect(once.now).toHaveBeenCalledTimes(4);

    const always = clockAhead(-20, 0, -20, 0, -20, 0);
    await expect(requireRightClock(database, always.limit)).rejects.toMatchObject({
        code: "CLOCK_WRONG",
        message: expect.stringContaining("too slowly"),
    });
    expect(always.now).toHaveBeenCalledTimes(6);
});

it("leaves the active pack as it is for a server whose clock is wrong, and tells it later", async () => {
    const database = connectForTest(await postgres.createDatabase());
    await runMigrations(database);
    const { version } = loadPack(fixturePack);
    const open = (limit?: ReturnType<typeof clockAhead>["limit"]) => {
        const check = openActivePackCheck(database, version.hash, DEFAULT_DATABASE_LIMITS, limit);
        onTestFinished(() => check.close());
        return check;
    };

    await expect(
        activatePack(database, version, {}, [], clockAhead(DAY).limit)
    ).rejects.toMatchObject({ code: "CLOCK_WRONG" });
    expect(await database.select().from(schema.packVersions)).toEqual([]);
    expect(await open().ask()).toEqual({ isActive: false, clock: null });

    await activatePack(database, version, {}, [], clockAhead(3).limit);
    expect(await open(clockAhead(3).limit).ask()).toMatchObject({
        isActive: true,
        clock: { verdict: "right" },
    });
    const { isActive, clock } = await open(clockAhead(-DAY).limit).ask();
    expect([isActive, clock?.verdict]).toEqual([true, "wrong"]);
    expect(clock?.aheadMs).toBeLessThan(-DAY * 1000 + 1000);
});
