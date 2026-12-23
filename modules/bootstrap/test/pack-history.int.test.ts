import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createServices } from "@4x-engine/application";
import { schema, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { createApp, type AppConfig } from "../src/app.js";
import { createPack, writePackInfo } from "./content-packs.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

/** Real, but remembers what it was given. */
vi.mock(import("@4x-engine/application"), async (importOriginal) => {
    const application = await importOriginal();
    return { ...application, createServices: vi.fn(application.createServices) };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** PACK_LOCK, which the engine keeps to itself. */
const PACK_LOCK = 4_000_000_003;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A pack folder with this version. `starting` is a number to change its content with. */
async function packOf(version: string, { starting = 0, id = "my-game" } = {}): Promise<string> {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100, starting }],
        buildings: [],
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id, version });

    return directory;
}

/** Boots a server on the pack and stops it when the test ends. */
async function boot(contentPackDir: string, config: Partial<AppConfig> = {}) {
    const app = await createApp({ databaseUrl, contentPackDir, authSecret: "test", ...config });
    onTestFinished(() => app.close());
}

/** Every pack the database has run, in the order it first ran them. */
async function history() {
    const rows = await database.select().from(schema.packVersions);

    return rows.toSorted((left, right) => Number(left.firstBootedAt) - Number(right.firstBootedAt));
}

const versions = async () =>
    (await history()).map(({ version, active }) => `${version}${active ? " active" : ""}`);

/** Starts servers while another one has its turn, and lets them go once all of them wait for it. */
async function bootTogether(
    directories: Array<string>,
    config: Partial<AppConfig> = {},
    waiting = "true"
) {
    const turn = await database.$client.connect();
    await turn.query(`select pg_advisory_lock(${PACK_LOCK})`);
    const boots = Promise.allSettled(directories.map((directory) => boot(directory, config)));
    try {
        await expectSessions(
            database,
            `wait_event = 'advisory' and query like '%pg_advisory_lock(%' and ${waiting}`,
            directories.length
        );
    } finally {
        await turn.query(`select pg_advisory_unlock(${PACK_LOCK})`);
        turn.release();
    }

    return (await boots).map((result) =>
        result.status === "fulfilled" ? "booted" : result.reason.code
    );
}

it("records the first pack and leaves it alone when it boots again", async () => {
    const directory = await packOf("1");
    // The game's clock has no say in the history.
    await boot(directory, { clock: { now: () => new Date("2001-01-01") } });

    const first = await history();
    expect(first).toEqual([
        {
            hash: expect.stringMatching(/^[0-9a-f]{64}$/),
            packId: "my-game",
            version: "1",
            fileHashes: {
                "pack.json": expect.stringMatching(/^[0-9a-f]{64}$/),
                "resources.json": expect.stringMatching(/^[0-9a-f]{64}$/),
                "buildings.json": expect.stringMatching(/^[0-9a-f]{64}$/),
            },
            idManifest: { "resources.json": ["food"], "buildings.json": [] },
            firstBootedAt: expect.any(Date),
            active: true,
            retiredAt: {},
            shape: {
                listLengths: { "signIn.days": 0, "vip.levels": 0 },
                time: { dayStartsAtHourUtc: 0, weekStartsOn: "monday" },
            },
        },
    ]);
    const {
        rows: [{ recent }],
    } = await database.execute<{ recent: boolean }>(
        "select first_booted_at > now() - interval '5 minutes' as recent from pack_versions"
    );
    expect(recent).toBe(true);

    // The same pack, written another way.
    await writeFile(
        join(directory, "resources.json"),
        '[\r\n{ "starting": 0.0, "defaultStorage": 1e2, "id": "food" }\r\n]'
    );
    await boot(directory);
    expect(await history()).toEqual(first);
});

it("makes a new version the active one and keeps the ones before it", async () => {
    await boot(await packOf("2026-02"));
    // Free text: it doesn't have to sort after the one before it.
    await boot(await packOf("2026-01"));
    await boot(await packOf("3", { starting: 5 }));

    expect(await versions()).toEqual(["2026-02", "2026-01", "3 active"]);
});

it.each([
    ["PACK_ID_MISMATCH", { version: "3", id: "other-game" }],
    ["PACK_VERSION_REUSED", { version: "2", starting: 5 }],
    ["PACK_VERSION_REUSED", { version: "1", starting: 5 }],
    ["PACK_DOWNGRADE", { version: "1" }],
])("refuses to boot with %s and changes nothing: %o", async (code, { version, ...changes }) => {
    await boot(await packOf("1"));
    await boot(await packOf("2"));
    const before = await history();
    const refused = await packOf(version, changes);

    await expect(boot(refused)).rejects.toThrow(
        expect.objectContaining({ code, message: expect.stringMatching(`^${code}: .*pack\\.json`) })
    );

    expect(await history()).toEqual(before);
    expect(before.map((row) => row.active)).toEqual([false, true]);
});

it("goes back to an older pack when that is allowed, and forward again without it", async () => {
    const [one, two] = [await packOf("1"), await packOf("2")];
    await boot(one);
    await boot(two);
    const [first, second] = await history();

    await boot(one, { allowPackDowngrade: true });
    expect(await history()).toEqual([
        { ...first, active: true },
        { ...second, active: false },
    ]);

    await boot(two);
    expect(await history()).toEqual([first, second]);
});

it("doesn't let a downgrade past the other rules", async () => {
    const config = { allowPackDowngrade: true };
    await boot(await packOf("1"));

    await expect(boot(await packOf("1", { starting: 5 }), config)).rejects.toThrow(
        expect.objectContaining({ code: "PACK_VERSION_REUSED" })
    );
    await expect(boot(await packOf("2", { id: "other-game" }), config)).rejects.toThrow(
        expect.objectContaining({ code: "PACK_ID_MISMATCH" })
    );
});

it("records one pack once when several servers start with it together", async () => {
    const directory = await packOf("1");

    expect(await bootTogether([directory, directory, directory])).toEqual(Array(3).fill("booted"));

    expect(await versions()).toEqual(["1 active"]);
});

it("leaves the last one active when servers start with different packs together", async () => {
    await boot(await packOf("0"));
    const directories = await Promise.all(["1", "2", "3", "4"].map((version) => packOf(version)));

    expect(await bootTogether(directories)).toEqual(Array(4).fill("booted"));

    const rows = await history();
    expect(new Set(rows.map(({ version }) => version))).toEqual(new Set(["0", "1", "2", "3", "4"]));
    expect(rows.map(({ active }) => active)).toEqual([false, false, false, false, true]);
    expect(new Set(rows.map(({ firstBootedAt }) => Number(firstBootedAt))).size).toBe(5);
});

it("checks each of several servers against what the one before it left", async () => {
    const directories = [await packOf("1"), await packOf("1", { starting: 5 })];

    const results = await bootTogether(directories);

    expect(results).toHaveLength(2);
    expect(new Set(results)).toEqual(new Set(["booted", "PACK_VERSION_REUSED"]));
    expect(await versions()).toEqual(["1 active"]);
});

it("waits for its turn longer than any limit on the database", async () => {
    const databaseLimits = { connectionMs: 2000, queryMs: 100, lockMs: 100, transactionMs: 100 };

    const results = await bootTogether(
        [await packOf("1")],
        { databaseLimits },
        "clock_timestamp() - query_start > interval '1 second'"
    );

    expect(results).toEqual(["booted"]);
});

it("keeps the old pack active when the new one can't be recorded", async () => {
    await boot(await packOf("1"));
    await database.execute(`
        create function refuse() returns trigger language plpgsql as $$ begin
            raise exception 'told to fail';
        end $$;
        create trigger refuse before insert on pack_versions
            for each row execute function refuse();
    `);

    await expect(boot(await packOf("2"))).rejects.toThrow();

    expect(await versions()).toEqual(["1 active"]);
});

it("orders packs by when they first ran, even if the database's clock goes back", async () => {
    const [one, two] = [await packOf("1"), await packOf("2")];
    await boot(one);
    await database.execute("update pack_versions set first_booted_at = now() + interval '1 day'");

    await boot(two);

    expect(await versions()).toEqual(["1", "2 active"]);
    await expect(boot(one)).rejects.toThrow(expect.objectContaining({ code: "PACK_DOWNGRADE" }));
});

it("has a database that refuses a second active pack", async () => {
    await boot(await packOf("1"));
    const [row] = await history();

    await expect(
        database.insert(schema.packVersions).values({ ...row, hash: "other", version: "2" })
    ).rejects.toThrow(
        expect.objectContaining({
            cause: expect.objectContaining({ constraint: "pack_versions_active_key" }),
        })
    );
});

it("tells the application which version is active", async () => {
    await boot(await packOf("1"));
    await boot(await packOf("2"));

    const active = (await history()).find((row) => row.active)!;
    expect(vi.mocked(createServices).mock.lastCall?.[0].packIdentity).toEqual({
        packId: "my-game",
        version: "2",
        hash: active.hash,
    });
});

/** A pack folder whose event `rush` and quest `daily` are retired as `retire` says. */
async function retiringPack(version: string, retire: { rush?: boolean; daily?: boolean }) {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [],
        events: [
            {
                id: "rush",
                durationSeconds: 60,
                rules: [{ on: "base.scouted", points: 1 }],
                ...(retire.rush && { retired: true }),
            },
        ],
        quests: {
            quests: [
                {
                    id: "daily",
                    reset: "daily",
                    steps: [
                        {
                            count: { on: "base.scouted", points: 1 },
                            target: 1,
                            reward: { resources: { food: 1 } },
                        },
                    ],
                    ...(retire.daily && { retired: true }),
                },
            ],
        },
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id: "my-game", version });

    return directory;
}

/** The retirement times saved with the active pack. */
async function activeTimes() {
    return (await history()).find(({ active }) => active)!.retiredAt;
}

/** The times the last server booted gave its pack's retired entries. */
function servedTimes() {
    const { pack } = vi.mocked(createServices).mock.lastCall![0];
    return {
        rush: pack.events.find(({ id }) => id === "rush")?.retiredAt?.toISOString(),
        daily: pack.quests.quests.find(({ id }) => id === "daily")?.retiredAt?.toISOString(),
    };
}

it("keeps when each entry was retired from the first pack that retired it on", async () => {
    await boot(await retiringPack("1", {}));
    expect(await activeTimes()).toEqual({});

    await boot(await retiringPack("2", { rush: true }));
    const { "events.rush": rush } = (await activeTimes())!;
    expect(servedTimes()).toEqual({ rush, daily: undefined });

    // Two servers with a pack that retires one more, at once: both keep the first time and agree
    // on the new one.
    const three = await retiringPack("3", { rush: true, daily: true });
    expect(await bootTogether([three, three])).toEqual(["booted", "booted"]);
    const { "quests.daily": daily, ...rest } = (await activeTimes())!;
    expect(rest).toEqual({ "events.rush": rush });
    expect(new Date(daily) > new Date(rush)).toBe(true);
    expect(servedTimes()).toEqual({ rush, daily });

    // A server that boots the active pack again gets the same times.
    await boot(three);
    expect(servedTimes()).toEqual({ rush, daily });
});

it("forgets a time once an entry is live again, and starts a new one when it is retired again", async () => {
    await boot(await retiringPack("1", { rush: true, daily: true }));
    const first = (await activeTimes())!;

    await boot(await retiringPack("2", { daily: true }));
    expect(await activeTimes()).toEqual({ "quests.daily": first["quests.daily"] });

    await boot(await retiringPack("3", { rush: true, daily: true }));
    const again = (await activeTimes())!;
    expect(again["quests.daily"]).toBe(first["quests.daily"]);
    expect(new Date(again["events.rush"]) > new Date(first["events.rush"])).toBe(true);

    // Back to the pack of version 2, which retires only the quest: it keeps the quest's time.
    await boot(await retiringPack("2", { daily: true }), { allowPackDowngrade: true });
    expect(await versions()).toEqual(["1", "2 active", "3"]);
    expect(await activeTimes()).toEqual({ "quests.daily": first["quests.daily"] });
    expect(servedTimes()).toEqual({ rush: undefined, daily: first["quests.daily"] });
});

/** A pack folder with this version and these units, each in a file of its own when `folder`. */
async function packWithUnits(version: string, ids: Array<string>, folder = false) {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [{ id: "camp", levels: [{ buildSeconds: 1 }] }],
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id: "my-game", version });
    const units = ids.map((id) => ({ id, trainedIn: "camp", trainSeconds: 1 }));
    if (folder) {
        await mkdir(join(directory, "units"));
        for (const unit of units) {
            await writeFile(join(directory, `units/${unit.id}.json`), JSON.stringify(unit));
        }
    } else {
        await writeFile(join(directory, "units.json"), JSON.stringify(units));
    }

    return directory;
}

it("refuses a pack without an id that any earlier pack had, not only the last one", async () => {
    await boot(await packWithUnits("1", ["scout", "archer"]));
    await boot(await packWithUnits("2", ["archer"]), { allowPackIdRemoval: true });
    // The active pack always boots again, whatever it once was allowed.
    await boot(await packWithUnits("2", ["archer"]));
    const before = await history();

    await expect(boot(await packWithUnits("3", ["archer", "guard"]))).rejects.toThrow(
        expect.objectContaining({
            code: "PACK_ID_REMOVED",
            message: "PACK_ID_REMOVED: units.scout",
        })
    );
    expect(await history()).toEqual(before);

    // Put back, in a folder instead of the one file.
    await boot(await packWithUnits("3", ["archer", "guard", "scout"], true));
    expect(await versions()).toEqual(["1", "2", "3 active"]);
});

it("keeps the servers of the active pack going when a new one breaks a rule", async () => {
    const old = await createApp({
        databaseUrl,
        contentPackDir: await packWithUnits("1", ["scout"]),
        authSecret: "test",
        packActiveCheckMs: 20,
    });
    onTestFinished(() => old.close());

    await expect(boot(await packWithUnits("2", []))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_ID_REMOVED" })
    );

    expect(await versions()).toEqual(["1 active"]);
    // Many checks later.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await old.inject({ method: "GET", url: "/ready" })).statusCode).toBe(200);
});

it("checks servers that start together against the ids of the one before", async () => {
    const [more, fewer] = [
        await packWithUnits("more", ["scout", "archer"]),
        await packWithUnits("fewer", ["scout"]),
    ];

    const [first, second] = await bootTogether([more, fewer]);

    // Whichever came first is in the history of the other: only the one with fewer can break it.
    expect(first).toBe("booted");
    expect(await versions()).toEqual(
        second === "booted" ? ["fewer", "more active"] : ["more active"]
    );
    expect(["booted", "PACK_ID_REMOVED"]).toContain(second);
});

const reward = { resources: { food: 1 } };
const questStep = { count: { on: "base.scouted", points: 1 }, target: 1, reward };

/** A pack with one of every append-only list, each with 2 entries unless `lengths` says. */
async function packOfLists(version: string, lengths: Record<string, number> = {}, time?: object) {
    const list = <T>(name: string, entryOf: (index: number) => T): Array<T> =>
        Array.from({ length: lengths[name] ?? 2 }, (_, index) => entryOf(index));
    const slots = list("slots", () => ({}));
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [
            {
                id: "hall",
                levels: list("levels", () => ({ buildSeconds: 1 })),
                ...(slots.length > 0 && { slots }),
            },
        ],
        research: [{ id: "logistics", levels: list("research", () => ({ researchSeconds: 1 })) }],
        quests: {
            quests: [
                {
                    id: "daily",
                    reset: "daily",
                    steps: list("steps", (index) => ({ ...questStep, target: index + 1 })),
                },
            ],
        },
        signIn: { days: list("days", () => ({ reward })) },
        vip: { levels: list("vip", (index) => ({ points: index * 10 })) },
        ...(time && { time }),
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id: "my-game", version });

    return directory;
}

it.each([
    ["levels", 1, "buildings.hall.levels 2 → 1"],
    // No `slots` field at all.
    ["slots", 0, "buildings.hall.slots 2 → 1"],
    ["research", 1, "research.logistics.levels 2 → 1"],
    ["steps", 1, "quests.daily.steps 2 → 1"],
    ["days", 1, "signIn.days 2 → 1"],
    ["vip", 1, "vip.levels 2 → 1"],
])("refuses a pack with fewer %s and takes one with more", async (name, length, change) => {
    await boot(await packOfLists("1"));

    await expect(boot(await packOfLists("2", { [name]: length }))).rejects.toThrow(
        expect.objectContaining({
            code: "PACK_LIST_SHRUNK",
            message: `PACK_LIST_SHRUNK: ${change}`,
        })
    );
    expect(await versions()).toEqual(["1 active"]);

    await boot(await packOfLists("2", { [name]: 3 }));
    expect(await versions()).toEqual(["1", "2 active"]);
});

it("refuses another start of the day unless that is allowed, and takes the defaults written out", async () => {
    await boot(await packOfLists("1"));
    const defaults = { dayStartsAtHourUtc: 0, weekStartsOn: "monday" };
    await boot(await packOfLists("2", {}, defaults));

    for (const [version, time, change] of [
        ["3", { dayStartsAtHourUtc: 4 }, "time.dayStartsAtHourUtc 0 → 4"],
        ["4", { weekStartsOn: "sunday" }, "time.weekStartsOn monday → sunday"],
    ] as const) {
        const directory = await packOfLists(version, {}, time);
        await expect(boot(directory)).rejects.toThrow(
            expect.objectContaining({
                code: "PACK_TIME_CHANGED",
                message: `PACK_TIME_CHANGED: ${change}`,
            })
        );
    }
    expect(await versions()).toEqual(["1", "2 active"]);

    await boot(await packOfLists("5", {}, { dayStartsAtHourUtc: 4 }), {
        allowPackTimeChange: true,
    });
    // Leaving the file out goes back to the defaults, which is a change too.
    await expect(boot(await packOfLists("6"))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_TIME_CHANGED" })
    );
});

it("boots on a database from before shapes were kept, and compares from then on", async () => {
    const one = await packOfLists("1");
    await boot(one);
    await database.execute("update pack_versions set shape = null");

    // With its own pack it learns the shape; the next pack is compared with it.
    await boot(one);
    await expect(boot(await packOfLists("2", { levels: 1 }))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_LIST_SHRUNK" })
    );

    // With a new pack there is nothing to compare it with yet, except the ids.
    await database.execute("update pack_versions set shape = null");
    await boot(await packOfLists("2", { levels: 1 }, { dayStartsAtHourUtc: 4 }));
    await expect(boot(await packOfLists("3", { levels: 1 }))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_TIME_CHANGED" })
    );
    await expect(boot(await packOf("3"))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_ID_REMOVED" })
    );
});

it("keeps the shape of a pack that becomes active again", async () => {
    const [one, two] = [await packOfLists("1"), await packOfLists("2")];
    await boot(one);
    await boot(two);
    await database.execute("update pack_versions set shape = null");

    await boot(one, { allowPackDowngrade: true });

    await expect(boot(await packOfLists("3", { vip: 1 }))).rejects.toThrow(
        expect.objectContaining({ code: "PACK_LIST_SHRUNK" })
    );
});
