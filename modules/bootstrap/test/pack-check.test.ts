import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import type { PackReport } from "../src/pack-check/pack-report.js";
import { runPackCheck } from "../src/pack-check/run-pack-check.js";
import { copyFixturePack, createPack, fixturePack, writePackInfo } from "./content-packs.js";

const step = { count: { on: "base.scouted", points: 1 }, target: 1 };
const reward = { resources: { food: 1 } };

const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [
        {
            id: "camp",
            levels: [
                { buildSeconds: 1, cost: { food: 5 } },
                { buildSeconds: 2, cost: { food: 50 } },
            ],
            slots: [{}, {}],
        },
    ],
    units: [
        { id: "scout", trainedIn: "camp", trainSeconds: 1 },
        { id: "archer", trainedIn: "camp", trainSeconds: 1 },
    ],
    quests: { quests: [{ id: "daily", reset: "daily", steps: [{ ...step, reward }] }] },
    vip: { levels: [{ points: 0 }, { points: 10 }] },
    map: { width: 10, height: 10, secondsPerTile: 1 },
};

async function packOf(
    packFiles: Record<string, unknown> = files,
    info: Record<string, unknown> = {}
): Promise<string> {
    const directory = await createPack(packFiles);
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, info);

    return directory;
}

/** Runs the command and reads its report. */
async function check(...args: Array<string>): Promise<{ exitCode: number; report: PackReport }> {
    const { exitCode, stdout, stderr } = await runPackCheck([...args, "--json"], "/");
    expect(stderr).toBe("");

    return { exitCode, report: JSON.parse(stdout) };
}

const changesOf = async (before: string, after: string) =>
    (await check(after, "--against", before)).report.changes!;

/** The changes of a file with nothing but these. */
const only = (file: string, changes: object) => ({
    file,
    added: [],
    removed: [],
    retired: [],
    restored: [],
    changed: [],
    settings: [],
    ...changes,
});

it("passes a valid pack on its own, and says what it couldn't check", async () => {
    const { exitCode, report } = await check(fixturePack);

    expect(exitCode).toBe(0);
    expect(report).toMatchObject({
        boots: true,
        pack: { packId: "fixture", hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
        comparedWith: null,
        violations: [],
        changes: null,
        notChecked: [expect.stringMatching("PACK_ID_REMOVED.*PACK_LIST_SHRUNK.*PACK_TIME_CHANGED")],
    });
});

it.each([
    ["INVALID_CONTENT_PACK", { ...files, units: [{ id: "scout" }] }],
    ["PACK_RETIRED_REFERENCE", { ...files, buildings: [{ ...files.buildings[0], retired: true }] }],
])("refuses a pack that isn't valid with %s", async (code, packFiles) => {
    const directory = await packOf(packFiles);

    for (const args of [[directory], [directory, "--against", await packOf()]]) {
        const { exitCode, report } = await check(...args);
        expect(exitCode).toBe(1);
        expect(report).toMatchObject({ boots: false, pack: null, violations: [{ code }] });
    }
});

it("refuses a pack with a file that isn't JSON", async () => {
    const directory = await packOf();
    await writeFile(join(directory, "units.json"), "[");

    expect(await check(directory)).toMatchObject({
        exitCode: 1,
        report: {
            violations: [
                {
                    code: "INVALID_CONTENT_PACK",
                    message: expect.stringContaining("units.json"),
                },
            ],
        },
    });
});

it("lists added, retired and changed entries by file, with their old and new values", async () => {
    const before = await packOf(files, { minClientVersion: { ios: "1.4.0", web: "1.0" } });
    const after = await packOf(
        {
            ...files,
            buildings: [
                {
                    id: "camp",
                    levels: [
                        { buildSeconds: 1, cost: { food: 5 } },
                        { buildSeconds: 2, cost: { food: 40 }, storage: { food: 9 } },
                        { buildSeconds: 3 },
                    ],
                    slots: [{}, {}],
                },
            ],
            units: [
                { id: "scout", trainedIn: "camp", trainSeconds: 1 },
                { id: "archer", trainedIn: "camp", trainSeconds: 1, retired: true },
                { id: "guard", trainedIn: "camp", trainSeconds: 1 },
            ],
            time: { weekStartsOn: "monday" },
            map: { width: 20, height: 10, secondsPerTile: 1 },
        },
        { minClientVersion: { ios: "1.5.0", android: "1.5.0" }, serverOnly: ["units.json"] }
    );

    const { exitCode, report } = await check(after, "--against", before);

    expect(exitCode).toBe(0);
    expect(report.changes).toEqual({
        paths: {
            added: ["time.json"],
            removed: [],
            changed: ["buildings.json", "map.json", "pack.json", "units.json"],
        },
        files: [
            only("buildings.json", {
                changed: [
                    {
                        id: "camp",
                        fields: [
                            { path: "buildings.camp.levels[1].cost.food", before: 50, after: 40 },
                            { path: "buildings.camp.levels[1].storage", after: { food: 9 } },
                            { path: "buildings.camp.levels[2]", after: { buildSeconds: 3 } },
                        ],
                    },
                ],
            }),
            only("map.json", { settings: [{ path: "map.width", before: 10, after: 20 }] }),
            only("pack.json", { settings: [{ path: "pack.serverOnly", after: ["units.json"] }] }),
            only("time.json", { settings: [{ path: "time.weekStartsOn", after: "monday" }] }),
            only("units.json", { added: ["guard"], retired: ["archer"] }),
        ],
        minClientVersion: [
            { platform: "ios", before: "1.4.0", after: "1.5.0" },
            { platform: "android", after: "1.5.0" },
            { platform: "web", before: "1.0" },
        ],
    });

    const back = await changesOf(after, before);
    expect(back.files).toContainEqual(
        only("units.json", { removed: ["guard"], restored: ["archer"] })
    );
});

it("passes a patch that makes the VIP level public or private again, as a new version", async () => {
    const makePublic = { ...files, vip: { ...files.vip, public: true } };
    const before = await packOf(files, { version: "1" });
    const after = await packOf(makePublic, { version: "2" });

    const { exitCode, report } = await check(after, "--against", before);
    expect(exitCode).toBe(0);
    expect(report.changes!.files).toContainEqual(
        only("vip.json", { settings: [{ path: "vip.public", after: true }] })
    );
    expect((await check(before, "--against", after)).exitCode).toBe(0);

    const reused = await packOf(makePublic, { version: "1" });
    const refused = await check(reused, "--against", before);
    expect(refused.exitCode).toBe(1);
    expect(refused.report.violations.map(({ code }) => code)).toEqual(["PACK_VERSION_REUSED"]);
});

it("reports every rule the previous pack shows, and exits with 1", async () => {
    const before = await packOf(files, { version: "1" });
    const after = await packOf(
        {
            ...files,
            buildings: [{ id: "camp", levels: [{ buildSeconds: 1 }] }],
            units: [{ id: "scout", trainedIn: "camp", trainSeconds: 1 }],
            time: { dayStartsAtHourUtc: 4 },
        },
        { version: "1" }
    );
    await rm(join(after, "vip.json"));

    const { exitCode, report } = await check(after, "--against", before);

    expect(exitCode).toBe(1);
    expect(report.boots).toBe(false);
    expect(report.violations.map(({ message }) => message)).toEqual([
        expect.stringMatching(/^PACK_VERSION_REUSED: .*"1"/),
        "PACK_ID_REMOVED: units.archer",
        "PACK_LIST_SHRUNK: buildings.camp.levels 2 → 1",
        "PACK_LIST_SHRUNK: buildings.camp.slots 2 → 1",
        "PACK_LIST_SHRUNK: vip.levels 2 → 0",
        "PACK_TIME_CHANGED: time.dayStartsAtHourUtc 0 → 4",
    ]);
    // It has no history but that one pack.
    expect(report.notChecked).toEqual([
        expect.stringContaining("PACK_ID_REMOVED, PACK_VERSION_REUSED"),
        expect.stringContaining("PACK_DOWNGRADE"),
    ]);
});

it("refuses to lose a commander, and lists one that is added or retired", async () => {
    const warden = { id: "warden", slots: ["leader"] };
    const before = await packOf({ ...files, commanders: [warden] });

    const lost = await check(await packOf(), "--against", before);
    expect(lost.exitCode).toBe(1);
    expect(lost.report.violations).toMatchObject([
        { code: "PACK_ID_REMOVED", message: "PACK_ID_REMOVED: commanders.warden" },
    ]);

    const beetle = { id: "beetle", slots: ["companion"] };
    const after = await packOf({ ...files, commanders: [{ ...warden, retired: true }, beetle] });
    expect((await changesOf(before, after)).files).toEqual([
        only("commanders.json", { added: ["beetle"], retired: ["warden"] }),
    ]);
});

it("refuses the pack of another game", async () => {
    const { exitCode, report } = await check(
        await packOf(files, { id: "other" }),
        "--against",
        await packOf()
    );

    expect(exitCode).toBe(1);
    expect(report.violations.map(({ code }) => code)).toEqual(["PACK_ID_MISMATCH"]);
});

it("takes no variable that allows something in development", async () => {
    const args = [await packOf({ ...files, units: [files.units[0]] }), "--against", await packOf()];
    vi.stubEnv("PACK_ALLOW_ID_REMOVAL", "true");
    onTestFinished(() => {
        vi.unstubAllEnvs();
    });

    expect((await check(...args)).exitCode).toBe(1);
});

it("doesn't take a file that became a folder for removed or changed entries", async () => {
    const before = await copyFixturePack();
    const after = await copyFixturePack();
    onTestFinished(() => rm(before, { recursive: true, force: true }));
    onTestFinished(() => rm(after, { recursive: true, force: true }));
    const kinds = ["units", "quests"];
    for (const kind of kinds) {
        await mkdir(join(after, kind));
        await rename(join(after, `${kind}.json`), join(after, `${kind}/all.json`));
    }

    const { exitCode, report } = await check(after, "--against", before);
    expect(exitCode).toBe(0);
    expect(report.changes).toEqual({
        paths: {
            added: ["quests/all.json", "units/all.json"],
            removed: ["quests.json", "units.json"],
            changed: ["pack.json"],
        },
        files: [],
        minClientVersion: [],
    });

    // One file per unit, in another order, with one changed.
    const units: Array<{ id: string; trainSeconds: number }> = JSON.parse(
        await readFile(join(after, "units/all.json"), "utf8")
    );
    await rm(join(after, "units/all.json"));
    units[0].trainSeconds += 1;
    for (const [index, unit] of units.toReversed().entries()) {
        await writeFile(join(after, `units/${index}.json`), JSON.stringify(unit));
    }
    const { files: byFile } = await changesOf(before, after);
    const ids = units.map(({ id }) => id);
    expect(byFile).toEqual([
        only("units/", {
            settings: [{ path: "units (order)", before: ids, after: ids.toReversed() }],
        }),
        only(`units/${units.length - 1}.json`, {
            changed: [
                {
                    id: ids[0],
                    fields: [
                        {
                            path: `units.${ids[0]}.trainSeconds`,
                            before: units[0].trainSeconds - 1,
                            after: units[0].trainSeconds,
                        },
                    ],
                },
            ],
        }),
    ]);
});

/** A drop table with these entries, by their weights. */
const table = (weights: Record<string, number>) => ({
    id: "egg",
    entries: Object.entries(weights).map(([id, weight]) => ({ id, weight, reward: {} })),
});

it("compares entries inside an entry by id, and other lists by place", async () => {
    const before = await packOf({ ...files, drops: [table({ common: 9, rare: 1 })] });
    const after = await packOf({ ...files, drops: [table({ epic: 1, rare: 2, common: 9 })] });

    const { files: byFile } = await changesOf(before, after);

    expect(byFile[0].changed?.[0].fields).toEqual([
        { path: "drops.egg.entries.rare.weight", before: 1, after: 2 },
        { path: "drops.egg.entries.epic", after: { id: "epic", weight: 1, reward: {} } },
        {
            path: "drops.egg.entries (order)",
            before: ["common", "rare"],
            after: ["rare", "common"],
        },
    ]);
});

/** A `base.json` with these alliance ranks. */
const ranks = (...ids: Array<string>) => ({ allianceRanks: ids.map((id) => ({ id })) });

it("names entries of lists inside a file with their list", async () => {
    const before = await packOf({ ...files, base: ranks("member") });
    const after = await packOf({ ...files, base: { ...ranks("member", "elder"), scoutCost: {} } });

    expect((await changesOf(before, after)).files).toEqual([
        only("base.json", {
            added: ["allianceRanks.elder"],
            settings: [{ path: "base.scoutCost", after: {} }],
        }),
    ]);
});

it("finds nothing between a pack and itself, written another way", async () => {
    const before = await packOf(files, { version: "1" });
    const after = await packOf(files, { version: "1" });
    await writeFile(join(after, "map.json"), '{"secondsPerTile":1.0,"height":10, "width":1e1}');

    const { exitCode, report } = await check(after, "--against", before);

    expect(exitCode).toBe(0);
    expect(report.changes).toEqual({
        paths: { added: [], removed: [], changed: [] },
        files: [],
        minClientVersion: [],
    });
});

it("prints the report as text", async () => {
    const before = await packOf(files, { id: "my-game", version: "1" });
    const after = await packOf(
        {
            ...files,
            units: [
                { ...files.units[0], trainSeconds: 2 },
                { id: "guard", trainedIn: "camp", trainSeconds: 1 },
            ],
        },
        { id: "my-game", version: "2", minClientVersion: { ios: "2.0" } }
    );

    const { exitCode, stdout } = await runPackCheck([after, "--against", before], "/");

    expect(exitCode).toBe(1);
    expect(stdout).toBe(`my-game 2, compared with 1 (the previous pack)

Files:
  changed: pack.json, units.json
units.json:
  added: guard
  removed: archer
  changed: scout
    units.scout.trainSeconds 1 → 2
minClientVersion:
  ios (none) → 2.0

Not checked:
  PACK_ID_REMOVED, PACK_VERSION_REUSED: compared with the previous pack only, not with the packs before it (--database does).
  PACK_DOWNGRADE: only a database knows which pack ran first (--database).

REFUSED: a server would not boot with this pack.
  PACK_ID_REMOVED: units.archer
`);
});

it("exits with 2 and an empty report when it can't check", async () => {
    const pack = await packOf();
    const broken = await packOf({ ...files, units: [{ id: "scout" }] });
    for (const [args, message] of [
        [[], "Name one pack folder; got 0."],
        [[pack, pack], "Name one pack folder; got 2."],
        [[pack, "--against"], "An option is unknown or has no value."],
        [[pack, "--agianst", pack], "An option is unknown or has no value."],
        [[pack, "--against", pack, "--database", "postgres://h/d"], "not both"],
        [["/no/such/pack"], "Can't read the pack folder /no/such/pack (ENOENT)."],
        [
            [pack, "--against", "/no/such/pack"],
            "Can't read the pack folder /no/such/pack (ENOENT).",
        ],
        [[pack, "--against", broken], "isn't valid for this engine"],
    ] as const) {
        const result = await runPackCheck(args, "/");
        expect(result).toMatchObject({ exitCode: 2, stdout: "" });
        expect(result.stderr).toContain(message);
    }
});

it("finds folders from where it was started", async () => {
    const root = join(fixturePack, "..");

    expect((await runPackCheck(["fixture", "--against", "./fixture"], root)).exitCode).toBe(0);
});

it("explains itself with --help", async () => {
    expect(await runPackCheck(["--help"], "/")).toMatchObject({
        exitCode: 0,
        stdout: expect.stringContaining("--against <dir>"),
    });
});
