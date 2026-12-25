import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { loadPack } from "../src/app.js";
import { createPack, writePackInfo } from "./content-packs.js";

const minimal = { resources: [{ id: "food", defaultStorage: 100 }], buildings: [] };

const crate = { id: "crate", effect: { type: "resources", amounts: { food: 1 } } };

const table = (id: string, weight = 1) => ({
    id,
    showOdds: false,
    entries: [
        { id: "crate", weight, reward: { items: { crate: 1 } } },
        { id: "nothing", weight: 1, reward: {} },
    ],
});

/** A pack folder with `files` next to the minimal ones, each given as its text or its JSON. */
async function packWith(files: Record<string, unknown>, info: Record<string, unknown> = {}) {
    const directory = await createPack(minimal);
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id: "my-game", version: "1", ...info });
    await writeFiles(directory, files);

    return directory;
}

async function writeFiles(directory: string, files: Record<string, unknown>) {
    for (const [path, contents] of Object.entries(files)) {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(
            join(directory, path),
            typeof contents === "string" ? contents : JSON.stringify(contents)
        );
    }
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

it("lists every file clients may get, and nothing a pack hides", async () => {
    const directory = await packWith(
        {
            "items.json": [crate],
            "commanders/warden.json": { id: "warden", slots: ["leader"] },
            "units/a.json": [],
            "units/b.json": [],
            "drops/eggs.json": [table("egg")],
            // Not a kind yet, so never read; once it is one, it is hidden like drops.
            "shops.json": [{ secret: true }],
            "notes.json": { secret: true },
        },
        { serverOnly: ["units/b.json"] }
    );

    const { manifest, files } = loadPack(directory).client;

    expect(Object.keys(manifest.files).toSorted()).toEqual([
        "buildings.json",
        "commanders/warden.json",
        "items.json",
        "pack.json",
        "resources.json",
        "units/a.json",
    ]);
    // units/a.json and buildings.json are both `[]`: one text, one key.
    expect(files.size).toBe(5);
    expect([...files.values()].join()).not.toMatch(/egg|secret|units\/b/);
});

it.each([
    ["one file", { "drops.json": [table("egg")] }],
    ["a folder", { "drops/eggs.json": [table("egg")], "drops/more.json": [table("more")] }],
])("hides the drop tables as %s, also when serverOnly doesn't name them", async (_, drops) => {
    const directory = await packWith({ "items.json": [crate], ...drops });

    const { client, version } = loadPack(directory);

    expect(Object.keys(version.fileHashes)).toEqual(expect.arrayContaining(Object.keys(drops)));
    expect(Object.keys(client.manifest.files)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^drops/)])
    );
    for (const path of Object.keys(drops)) {
        expect(client.files.has(version.fileHashes[path] ?? "")).toBe(false);
    }
});

it("gives clients only the id, version and minimum app versions of pack.json", async () => {
    const directory = await packWith(
        { "items.json": [crate] },
        { serverOnly: ["items.json"], minClientVersion: { ios: "1.4.0" } }
    );

    const { manifest, files } = loadPack(directory).client;
    const text = files.get(manifest.files["pack.json"] ?? "");

    expect(JSON.parse(text ?? "null")).toEqual({
        id: "my-game",
        version: "1",
        minClientVersion: { ios: "1.4.0" },
    });
    expect(text).not.toContain("items");
});

it("keys each file by the hash of its text, which is the hash the database keeps", async () => {
    const directory = await packWith({ "items.json": [crate] });

    const { client, version } = loadPack(directory);

    for (const [path, key] of Object.entries(client.manifest.files)) {
        expect(sha256(client.files.get(key) ?? "")).toBe(key);
        if (path !== "pack.json") {
            expect(key).toBe(version.fileHashes[path]);
        }
    }
});

it("keeps text and numbers as the hash has them", async () => {
    // Written by hand: composed and decomposed é, an emoji, a lone surrogate, and numbers that
    // JSON.parse rounds or that JSON writes another way.
    const files = {
        "resources.json":
            '[{ "id": "food", "defaultStorage": 1E21, "starting": 0.30000000000000004 }]',
        "products.json":
            '[{ "id": "\u00e9-e\u0301-🐜-\\ud800", "limit": 9.007199254740991e15,' +
            ' "reward": { "resources": { "food": 1.0e2 } } }]',
    };
    const directory = await packWith(files);

    const { client, version } = loadPack(directory);
    const textOf = (path: string) => client.files.get(client.manifest.files[path] ?? "") ?? "";

    for (const [path, written] of Object.entries(files)) {
        expect(client.manifest.files[path]).toBe(version.fileHashes[path]);
        expect(sha256(textOf(path))).toBe(client.manifest.files[path]);
        expect(JSON.parse(textOf(path))).toEqual(JSON.parse(written));
    }
    expect(textOf("resources.json")).toBe(
        '[{"defaultStorage":1e+21,"id":"food","starting":0.30000000000000004}]'
    );
    expect(textOf("products.json")).toBe(
        '[{"id":"\u00e9-e\u0301-🐜-\\ud800","limit":9007199254740991,' +
            '"reward":{"resources":{"food":100}}}]'
    );
});

it("changes the pack's hash for clients only when what they can get changes", async () => {
    const directory = await packWith({ "items.json": [crate], "drops.json": [table("egg", 1)] });
    const before = loadPack(directory);

    await writeFiles(directory, { "drops.json": [table("egg", 2)] });
    const hidden = loadPack(directory);
    await writePackInfo(directory, { id: "my-game", version: "2" });
    const renamed = loadPack(directory);

    // Its stored hash changes, so a player can't use the one clients see to guess the weights.
    expect(hidden.version.hash).not.toBe(before.version.hash);
    expect(hidden.client.manifest).toEqual(before.client.manifest);
    expect(renamed.client.manifest.hash).not.toBe(hidden.client.manifest.hash);
    expect(renamed.client.manifest.version).toBe("2");
});
