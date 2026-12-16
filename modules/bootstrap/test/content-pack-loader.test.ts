import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { loadPack } from "../src/app.js";
import { createPack, writePackInfo } from "./content-packs.js";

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
        minClientVersion: { ios: "1.4.0", web: "12" },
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
