import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { runPackCheck } from "../src/pack-check/run-pack-check.js";
import { createPack, writePackInfo } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const command = fileURLToPath(new URL("../dist/pack-check.js", import.meta.url));

/** Nowhere in any output: characters a URL has to encode, too. */
const PASSWORD = "s3cret/p@ss#w0rd";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
/** The same database, as a user who may only read `pack_versions` on one connection. */
let reader: URL;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    const role = `reader_${crypto.randomUUID().replaceAll("-", "")}`;
    await database.execute(`create role ${role} login password '${PASSWORD}' connection limit 1`);
    await database.execute(`alter default privileges grant select on tables to ${role}`);
    reader = new URL(databaseUrl);
    reader.username = role;
    reader.password = encodeURIComponent(PASSWORD);
});

type PackOptions = {
    units?: ReadonlyArray<string>;
    retired?: ReadonlyArray<string>;
    levels?: number;
    time?: object;
    id?: string;
};

async function packOf(
    version: string,
    { units = ["scout"], retired = [], levels = 2, time, id = "my-game" }: PackOptions = {}
): Promise<string> {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [
            { id: "camp", levels: Array.from({ length: levels }, () => ({ buildSeconds: 1 })) },
        ],
        units: units.map((unit) => ({
            id: unit,
            trainedIn: "camp",
            trainSeconds: 1,
            ...(retired.includes(unit) && { retired: true }),
        })),
        ...(time && { time }),
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id, version });

    return directory;
}

/** Boots a server on the pack and stops it again. */
async function boot(contentPackDir: string, config: Partial<AppConfig> = {}) {
    const app = await createApp({ databaseUrl, contentPackDir, authSecret: "test", ...config });
    await app.close();
}

async function check(directory: string) {
    const { exitCode, stdout, stderr } = await runPackCheck(
        [directory, "--database", reader.href, "--json"],
        "/"
    );
    expect(stderr).toBe("");

    return { exitCode, report: JSON.parse(stdout) };
}

it("compares with every pack the database has run, and changes nothing", async () => {
    await boot(await packOf("1", { units: ["scout", "archer"] }));
    await boot(await packOf("2", { units: ["scout"] }), { allowPackIdRemoval: true });
    const stored = await database.execute("select * from pack_versions order by version");

    const { exitCode, report } = await check(
        await packOf("3", { units: ["scout", "guard"], levels: 1, time: { dayStartsAtHourUtc: 4 } })
    );

    expect(exitCode).toBe(1);
    expect(report).toMatchObject({
        boots: false,
        comparedWith: { source: "database", packId: "my-game", version: "2" },
        violations: [
            // Gone since version 1, which isn't the active one.
            { code: "PACK_ID_REMOVED", message: "PACK_ID_REMOVED: units.archer" },
            { code: "PACK_LIST_SHRUNK", message: "PACK_LIST_SHRUNK: buildings.camp.levels 2 → 1" },
            {
                code: "PACK_TIME_CHANGED",
                message: "PACK_TIME_CHANGED: time.dayStartsAtHourUtc 0 → 4",
            },
        ],
    });
    expect((await database.execute("select * from pack_versions order by version")).rows).toEqual(
        stored.rows
    );
});

it.each([
    ["PACK_ID_MISMATCH", "3", { id: "other-game" }],
    ["PACK_VERSION_REUSED", "1", { levels: 3 }],
    ["PACK_DOWNGRADE", "1", {}],
] as const)("finds %s as the boot does", async (code, version, options) => {
    await boot(await packOf("1"));
    await boot(await packOf("2"));
    const directory = await packOf(version, options);

    const { exitCode, report } = await check(directory);

    expect(exitCode).toBe(1);
    expect(report.violations).toMatchObject([{ code }]);
    await expect(boot(directory)).rejects.toThrow(
        expect.objectContaining({ code, message: report.violations[0].message })
    );
});

it("passes a good patch, with the added and retired ids and what it can't know", async () => {
    await boot(await packOf("1", { units: ["scout", "archer", "guard"], retired: ["guard"] }));

    const { exitCode, report } = await check(
        await packOf("2", { units: ["scout", "archer", "guard", "rider"], retired: ["archer"] })
    );

    expect(exitCode).toBe(0);
    expect(report).toMatchObject({ boots: true, violations: [] });
    expect(report.changes).toEqual({
        paths: { added: [], removed: [], changed: ["pack.json", "units.json"] },
        files: [
            {
                file: "units.json",
                added: ["rider"],
                removed: [],
                retired: ["archer"],
                restored: ["guard"],
                changed: null,
                settings: null,
            },
        ],
        minClientVersion: null,
    });
    expect(report.notChecked).toEqual([expect.stringContaining("Changed ids, fields")]);
});

it("doesn't trip over when an entry was retired", async () => {
    await boot(await packOf("1", { retired: ["scout"] }));
    await database.execute(
        `update pack_versions set retired_at = '{"units.scout": "2001-01-01T00:00:00.000Z"}'`
    );

    const { exitCode, report } = await check(await packOf("2", { retired: ["scout"] }));

    expect(exitCode).toBe(0);
    expect(report.changes.files).toEqual([]);
});

it("passes the active pack, and any pack on a database that has run none", async () => {
    const directory = await packOf("1");
    const empty = await check(directory);
    expect(empty).toMatchObject({
        exitCode: 0,
        report: { comparedWith: null, changes: null },
    });
    expect(empty.report.notChecked).toEqual([expect.stringContaining("has run none yet")]);

    await boot(directory);
    expect(await check(directory)).toMatchObject({
        exitCode: 0,
        report: { violations: [], changes: { paths: { changed: [] }, files: [] } },
    });
});

it("checks what it can on a database from before the later columns", async () => {
    await boot(await packOf("1", { units: ["scout", "archer"] }));
    await database.execute("alter table pack_versions drop column shape, drop column retired_at");

    const good = await check(
        await packOf("2", { units: ["scout", "archer"], retired: ["archer"], levels: 1 })
    );
    expect(good).toMatchObject({ exitCode: 0, report: { changes: { files: [] } } });
    expect(good.report.notChecked).toEqual([
        expect.stringContaining("PACK_LIST_SHRUNK, PACK_TIME_CHANGED"),
        expect.stringContaining("Newly retired ids"),
        expect.stringContaining("Changed ids, fields"),
    ]);

    expect(await check(await packOf("2"))).toMatchObject({
        exitCode: 1,
        report: { violations: [{ message: "PACK_ID_REMOVED: units.archer" }] },
    });
});

/** Runs the built command, as a game's CI does. */
function runBuilt(...args: Array<string>) {
    return new Promise<{ exitCode: unknown; output: string; stdout: string }>((resolve) => {
        execFile(process.execPath, [command, ...args], (error, stdout, stderr) =>
            resolve({ exitCode: error ? error.code : 0, output: stdout + stderr, stdout })
        );
    });
}

it("never prints a secret of the URL, whatever goes wrong", async () => {
    const directory = await packOf("1");
    await boot(directory);
    const variant = (change: (url: URL) => void) => {
        const url = new URL(reader);
        change(url);
        return url.href;
    };
    const { username, hostname, port, pathname } = reader;
    // Characters that should have been encoded put parts of the password elsewhere in the URL.
    const unencoded = `postgres://${username}:${PASSWORD}@${hostname}:${port}${pathname}`;

    // The built command, so that whatever it prints counts, also what no result holds. All at once,
    // since each process takes a while to start, so the user needs a connection for each.
    await database.execute(`alter role ${username} connection limit -1`);
    const cases = [
        [[directory, "--database", reader.href], 0, "OK"],
        [[directory, "--database", variant((url) => (url.password = "s3cret-wrong"))], 2, "28P01"],
        [[directory, "--database", variant((url) => (url.pathname = "/s3cret"))], 2, "3D000"],
        [[directory, "--database", variant((url) => (url.port = "1"))], 2, "ECONNREFUSED"],
        [[directory, "--database", unencoded], 2, "Couldn't read"],
        [[directory, "--database", `postgres://${username}:${PASSWORD}@`], 2, "Couldn't read"],
        [[directory, "--database", PASSWORD], 2, "starts with postgres://"],
        [[directory, `--databse=${reader.href}`], 2, "An option is unknown"],
        // The URL where a folder belongs.
        [[directory, "--against", reader.href], 2, "A pack folder can't be a URL"],
        [[reader.href], 2, "A pack folder can't be a URL"],
        [[reader.href, "--against", directory], 2, "A pack folder can't be a URL"],
        [[directory, reader.href], 2, "Name one pack folder; got 2."],
    ] as const;
    const results = await Promise.all(cases.map(([args]) => runBuilt(...args)));

    for (const [index, { exitCode: exited, output }] of results.entries()) {
        const [, exitCode, text] = cases[index];
        expect(output).toContain(text);
        expect(exited).toBe(exitCode);
        expect(output).not.toMatch(/s3cret|p@ss|w0rd|p%40ss/);
        expect(output).not.toContain(username);
    }
});

it("exits as the built command with 1 for a refused pack, and prints JSON only", async () => {
    await boot(await packOf("1", { levels: 3 }));

    const { exitCode, stdout } = await runBuilt(
        await packOf("2"),
        "--database",
        reader.href,
        "--json"
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
        boots: false,
        violations: [{ code: "PACK_LIST_SHRUNK" }],
    });
});
