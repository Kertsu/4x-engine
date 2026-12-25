import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { loadContentPack, loadPack } from "../src/app.js";
import { copyFixturePack, createPack, writePackInfo } from "./content-packs.js";

const minimal = { resources: [{ id: "food", defaultStorage: 100 }], buildings: [] };

/** A pack folder with exactly `files`, each given as its text or as the JSON it holds. */
async function packWith(files: Record<string, unknown>): Promise<string> {
    const directory = await createPack(minimal);
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    for (const [path, contents] of Object.entries(files)) {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(
            join(directory, path),
            typeof contents === "string" ? contents : JSON.stringify(contents)
        );
    }

    return directory;
}

const building = (id: string, seconds = 60) => ({ id, levels: [{ buildSeconds: seconds }] });

const crate = { id: "crate", effect: { type: "resources", amounts: { food: 1 } } };

const offer = (id: string) => ({
    id,
    currency: "food",
    price: 1,
    reward: { resources: { food: 1 } },
});

const table = (id: string, itemId: string) => ({
    id,
    entries: [{ id: "only", weight: 1, reward: { items: { [itemId]: 1 } } }],
});

const quest = (id: string) => ({
    id,
    reset: "none",
    steps: [
        {
            count: { on: "spawn.defeated", points: 1 },
            target: 1,
            reward: { resources: { food: 1 } },
        },
    ],
});

const invalid = (...parts: Array<string>) =>
    expect.objectContaining({
        code: "INVALID_CONTENT_PACK",
        message: expect.stringMatching(new RegExp(parts.map(RegExp.escape).join(".*"), "s")),
    });

it("reads what pack.json says about the pack", async () => {
    const info = {
        id: "my-game",
        version: "2026-12-16 hotfix",
        serverOnly: ["buildings.json"],
        minClientVersion: { ios: "1.4.0", android: "2.0.0.17+321", web: "12" },
    };

    expect(loadPack(await packWith({ "pack.json": info })).info).toEqual(info);
});

it("needs only an id and a version in pack.json", async () => {
    const directory = await packWith({ "pack.json": { id: "my-game", version: "1" } });

    expect(loadPack(directory).info).toEqual({
        id: "my-game",
        version: "1",
        serverOnly: [],
        minClientVersion: {},
    });
});

it.each(["pack.json", "resources.json", "buildings.json"])(
    "refuses a pack without %s",
    async (file) => {
        const directory = await packWith({});
        await rm(join(directory, file));

        expect(() => loadPack(directory)).toThrow(invalid(directory, "has no", file));
    }
);

it.each([
    ["no id", { id: undefined }, "id"],
    ["an id that is no slug", { id: "My Game" }, "id"],
    ["no version", { version: undefined }, "version"],
    ["an empty version", { version: "" }, "version"],
    ["a version with a space after it", { version: "1 " }, "version"],
    ["a version of two lines", { version: "1\n2" }, "version"],
    ["a version that is a number", { version: 1 }, "version"],
    ["an unknown field", { minClientVersions: {} }, "minClientVersions"],
    ["an unknown platform", { minClientVersion: { windows: "1" } }, "windows"],
    ["a client version with a suffix", { minClientVersion: { ios: "1.4-beta" } }, "ios"],
    ["a client version with a v", { minClientVersion: { android: "v1.4" } }, "android"],
    ["a client version with a space", { minClientVersion: { web: "1.4 " } }, "web"],
    ["an empty client version", { minClientVersion: { ios: "" } }, "ios"],
    ["a client version of 33 characters", { minClientVersion: { ios: "1".repeat(33) } }, "ios"],
    ["a server-only file it doesn't have", { serverOnly: ["events.json"] }, "serverOnly[0]"],
    ["itself as a server-only file", { serverOnly: ["pack.json"] }, "serverOnly[0]"],
])("refuses a pack.json with %s", async (_, info, problem) => {
    const directory = await packWith({});
    await writePackInfo(directory, info);

    expect(() => loadPack(directory)).toThrow(invalid("pack.json", problem));
});

it.each(["pack.json", "units.json"])("names %s when it isn't JSON", async (file) => {
    const directory = await packWith({ [file]: '{ "id": ' });

    expect(() => loadPack(directory)).toThrow(invalid(`in ${file}: `, "JSON"));
});

/** Replaces `<kind>.json` by a folder that gives every entry a file of its own. */
async function splitKind(directory: string, kind: string, entries: Array<object>) {
    await rm(join(directory, `${kind}.json`), { force: true });
    await mkdir(join(directory, kind));
    // Written last to first: the order must come from the names.
    for (const [index, entry] of [...entries.entries()].toReversed()) {
        const name = `${String(index).padStart(2, "0")}.json`;
        await writeFile(join(directory, kind, name), JSON.stringify(entry));
    }
}

it.each([
    ["quests.json", ["quests.json"]],
    ["one file of quests/", ["quests/settings.json"]],
    ["two files of quests/", ["quests/a.json", "quests/b.json"]],
])("refuses a quest reset in %s and names time.json", async (_, paths) => {
    const settings = { reset: { offsetSeconds: 3600 }, quests: [] };
    const directory = await packWith(Object.fromEntries(paths.map((path) => [path, settings])));

    expect(() => loadPack(directory)).toThrow(
        invalid("reset moved to time.json", "at quests.reset")
    );
});

describe("a kind as a folder", () => {
    it("loads the same as one file, for every list kind", async () => {
        const directory = await copyFixturePack();
        onTestFinished(() => rm(directory, { recursive: true, force: true }));
        const products = ["starter.pack", "big.pack"].map((id) => ({
            id,
            reward: { resources: { alpha: 5 } },
        }));
        await writeFile(join(directory, "products.json"), JSON.stringify(products));
        const drops = ["egg", "crate"].map((id) => ({
            id,
            entries: [{ id: "alpha", weight: 1, reward: { resources: { alpha: 5 } } }],
        }));
        await writeFile(join(directory, "drops.json"), JSON.stringify(drops));
        const commanders = [
            { id: "warden", slots: ["leader"] },
            { id: "beetle", slots: ["companion"] },
        ];
        await writeFile(join(directory, "commanders.json"), JSON.stringify(commanders));
        const asFiles = loadContentPack(directory);
        expect(asFiles.commanders).toEqual(
            commanders.map((commander) => ({ ...commander, levels: [{ xp: 0 }] }))
        );
        expect(asFiles.drops.map(({ id }) => id)).toEqual(["egg", "crate"]);

        const kinds =
            "buildings units encounters research items roles commanders events store products drops";
        for (const kind of kinds.split(" ")) {
            const entries = JSON.parse(await readFile(join(directory, `${kind}.json`), "utf8"));
            expect(entries.length).toBeGreaterThan(0);
            await splitKind(directory, kind, entries);
        }
        const quests = JSON.parse(await readFile(join(directory, "quests.json"), "utf8"));
        await splitKind(directory, "quests", quests.quests);

        expect(loadContentPack(directory)).toEqual(asFiles);
    });

    it("lists entries by file name, then by their place in the file", async () => {
        const { content } = loadPack(
            await packWith({
                "store/b.json": [offer("from-b-1"), offer("from-b-2")],
                "store/a-2.json": offer("from-a-2"),
                "store/Z.json": offer("from-upper-z"),
                "store/a.json": offer("from-a"),
                "store/10.json": offer("from-10"),
                "store/9.json": offer("from-9"),
            })
        );

        // Plain character order: digits, capitals, small letters, and "-" before ".".
        expect(content.store.map(({ id }) => id)).toEqual([
            "from-10",
            "from-9",
            "from-upper-z",
            "from-a-2",
            "from-a",
            "from-b-1",
            "from-b-2",
        ]);
    });

    it("may leave an entry file empty and have hidden files and links", async () => {
        const directory = await packWith({
            "units/none.json": [],
            "units/.DS_Store": "binary",
            "units/._none.json": "binary",
            "items/.keep": "",
            "elsewhere/crate.json": crate,
        });
        await symlink(join("..", "elsewhere", "crate.json"), join(directory, "items/crate.json"));

        const { content } = loadPack(directory);

        expect(content.units).toEqual([]);
        expect(content.items.map(({ id }) => id)).toEqual(["crate"]);
    });

    it("may hold files in the form of quests.json", async () => {
        const { content } = loadPack(
            await packWith({
                "quests/hunts.json": quest("hunts"),
                "quests/z.json": { quests: [quest("last")] },
            })
        );

        expect(content.quests.quests.map(({ id }) => id)).toEqual(["hunts", "last"]);
    });

    it("refuses both forms of one kind, even with an empty folder", async () => {
        const directory = await packWith({ "units.json": [] });
        await mkdir(join(directory, "units"));

        expect(() => loadPack(directory)).toThrow(
            expect.objectContaining({
                code: "PACK_DUPLICATE_KIND_SOURCE",
                message: expect.stringMatching(/both units\.json and a units\/ folder/),
            })
        );
    });

    it.each([
        ["items", crate],
        ["quests", { quests: [quest("crate")] }],
    ])("refuses an id that two files of %s have", async (kind, contents) => {
        const other = kind === "items" ? [crate] : quest("crate");
        const directory = await packWith({
            [`${kind}/a.json`]: contents,
            [`${kind}/b.json`]: other,
        });

        expect(() => loadPack(directory)).toThrow(
            expect.objectContaining({
                code: "PACK_DUPLICATE_KIND_SOURCE",
                message: expect.stringContaining(
                    `"crate" is in both ${kind}/a.json and ${kind}/b.json`
                ),
            })
        );
    });

    it("names the file of an entry that isn't valid", async () => {
        const directory = await packWith({
            "items/a.json": [crate, { ...crate, id: "other" }],
            "items/b.json": [
                { ...crate, id: "good" },
                { id: "Bad Id", effect: crate.effect },
            ],
            "quests/a.json": quest("fine"),
            "quests/b.json": { ...quest("broken"), reset: "hourly" },
            "units/a.json": null,
        });

        const refused = expect(() => loadPack(directory));
        refused.toThrow(invalid("(in items/b.json)", "at items[3].id"));
        refused.toThrow(invalid("(in quests/b.json)", "at quests.quests[1].reset"));
        refused.toThrow(invalid("(in units/a.json)", "at units[0]"));
    });

    it("names the file of a reference to something unknown", async () => {
        const directory = await packWith({
            "store/a.json": offer("known"),
            "store/b.json": { ...offer("unknown"), currency: "gold" },
        });

        expect(() => loadPack(directory)).toThrow(
            invalid("(in store/b.json)", "at store[1].currency")
        );
    });

    it("names the file of a drop table's entry", async () => {
        const directory = await packWith({
            "drops/a.json": table("known", "crate"),
            "drops/b.json": [table("other", "crate"), table("unknown", "relic")],
            "items/crate.json": crate,
        });

        expect(() => loadPack(directory)).toThrow(
            invalid("(in drops/b.json)", "at drops[2].entries[0].reward.items.relic")
        );
    });

    it("refuses a table that hides its chances and is for sale", async () => {
        const directory = await packWith({
            "drops/egg.json": { ...table("egg", "crate"), showOdds: false },
            "items/egg.json": { id: "egg", effect: { type: "drop", drop: "egg" } },
            "items/crate.json": crate,
            "products.json": [{ id: "egg.pack", reward: { items: { egg: 1 } } }],
        });

        expect(() => loadPack(directory)).toThrow(
            expect.objectContaining({
                code: "HIDDEN_ODDS_FOR_SALE",
                message: expect.stringContaining('product "egg.pack" gives item "egg"'),
            })
        );
    });

    it("refuses an unknown field next to the quests of a file", async () => {
        const directory = await packWith({ "quests/a.json": { quests: [], resets: {} } });

        expect(() => loadPack(directory)).toThrow(invalid("resets"));
    });

    it.each([
        ["a file that isn't .json", "units/README.md", "units/README.md"],
        ["an ending in capitals", "units/knight.JSON", "units/knight.JSON"],
        ["a nested folder", "units/cavalry/knight.json", "units/cavalry"],
        [
            "a nested folder named like a file",
            "units/cavalry.json/knight.json",
            "units/cavalry.json",
        ],
        ["a name with a space", "units/my knight.json", "units/my knight.json"],
        ["a name outside ASCII", "units/ch\u00e2teau.json", ""],
    ])("refuses %s in it", async (_, path, named) => {
        const directory = await packWith({ [path]: [] });

        expect(() => loadPack(directory)).toThrow(invalid(named, "doesn't belong there"));
    });

    it("refuses one without files", async () => {
        const directory = await packWith({ "units/.keep": "" });

        expect(() => loadPack(directory)).toThrow(invalid("units/ folder has no files"));
    });

    it.each(["resources", "matches", "map", "base", "time"])("refuses one for %s", async (kind) => {
        const directory = await packWith({ [`${kind}/a.json`]: [] });

        expect(() => loadPack(directory)).toThrow(invalid(`${kind} can't be a folder`));
    });

    it("can be the buildings, and its files can be server-only", async () => {
        const directory = await packWith({
            "buildings/hall.json": building("hall"),
            "buildings/walls.json": [building("wall"), building("gate")],
        });
        await rm(join(directory, "buildings.json"));
        await writePackInfo(directory, { serverOnly: ["buildings/hall.json"] });

        const { info, content } = loadPack(directory);

        expect(info.serverOnly).toEqual(["buildings/hall.json"]);
        expect(content.buildings.map(({ id }) => id)).toEqual(["hall", "wall", "gate"]);

        await writePackInfo(directory, { serverOnly: ["buildings.json"] });
        expect(() => loadPack(directory)).toThrow(invalid("pack.json", "serverOnly[0]"));
    });
});
