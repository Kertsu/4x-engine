import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { hashJson } from "@4x-engine/persistence";
import { expect, it, onTestFinished } from "vitest";

import { loadPack } from "../src/app.js";
import { copyFixturePack, createPack, writePackInfo } from "./content-packs.js";

const hashOf = (text: string) => hashJson(JSON.parse(text));

const versionOf = (directory: string) => loadPack(directory).version;

async function fixtureCopy(): Promise<string> {
    const directory = await copyFixturePack();
    onTestFinished(() => rm(directory, { recursive: true, force: true }));

    return directory;
}

it.each([
    ["key order, at any depth", '{"a":{"x":1,"y":2},"b":3}', '{"b":3,"a":{"y":2,"x":1}}'],
    ["the order of keys that are numbers", '{"10":1,"9":2,"a":3}', '{"a":3,"9":2,"10":1}'],
    ["whitespace and line endings", '[1,{"a":2}]', '\r\n[ 1,\r\n\t{ "a" : 2 }\n]\n'],
    ["how a number is written", "[1,100,0.5,0]", "[1.0,1e2,5E-1,-0]"],
    ["how a character is written", '["é/\\n"]', '["\\u00e9\\/\\u000a"]'],
])("ignores %s", (_, one, other) => {
    expect(hashOf(other)).toBe(hashOf(one));
});

it.each([
    ["the order of a list", "[1,2]", "[2,1]"],
    ["a text and a number", '["1"]', "[1]"],
    ["a missing field and null", "{}", '{"a":null}'],
    ["composed and decomposed characters", '["\\u00e9"]', '["e\\u0301"]'],
    ["nesting", "[[1],2]", "[[1,2]]"],
    ["where one key ends", '{"a":1,"b":2}', '{"a\\":1,\\"b":2}'],
])("tells %s apart", (_, one, other) => {
    expect(hashOf(other)).not.toBe(hashOf(one));
});

it("keeps the hashes that databases already hold", async () => {
    // If this fails, every game's next boot is refused with PACK_VERSION_REUSED.
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 1.5 }],
        buildings: [],
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writePackInfo(directory, { id: "my-game", version: "é 1" });

    expect(hashOf('{"b":[1.50,"é\\n"],"a":{"9":null,"10":true}}')).toBe(
        "78d134a92a043a16b8d08b0f8d405c16d986bc1e0b1709a8c8b2f796d3e41bb8"
    );
    expect(versionOf(directory)).toMatchObject({
        hash: "dbad0609186c722081e0f053fcc054b685e56a1682bdfb199929f27152c57f63",
    });
});

it("gives every file a hash and the pack one of all of them", async () => {
    const directory = await fixtureCopy();
    const before = versionOf(directory);
    expect(Object.keys(before.fileHashes)).toContain("pack.json");
    expect(before.fileHashes["units.json"]).toBe(
        hashOf(await readFile(join(directory, "units.json"), "utf8"))
    );

    const units = JSON.parse(await readFile(join(directory, "units.json"), "utf8"));
    units[0].trainSeconds += 1;
    await writeFile(join(directory, "units.json"), JSON.stringify(units));
    const after = versionOf(directory);

    expect(after.hash).not.toBe(before.hash);
    const changed = Object.keys(after.fileHashes).filter(
        (path) => after.fileHashes[path] !== before.fileHashes[path]
    );
    expect(changed).toEqual(["units.json"]);
});

it("counts time.json towards the hash of the pack", async () => {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [],
        time: { dayStartsAtHourUtc: 0 },
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const before = versionOf(directory);
    await writeFile(join(directory, "time.json"), '{ "dayStartsAtHourUtc": 4 }');
    const after = versionOf(directory);

    expect(after.hash).not.toBe(before.hash);
    expect(after.fileHashes).toEqual({
        ...before.fileHashes,
        "time.json": hashOf('{ "dayStartsAtHourUtc": 4 }'),
    });
});

it("counts chat.json towards the hash of the pack", async () => {
    const files = { resources: [{ id: "food", defaultStorage: 100 }], buildings: [] };
    const directory = await createPack({ ...files, chat: { world: {} } });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const before = versionOf(directory);
    await writeFile(join(directory, "chat.json"), '{ "world": { "keep": 50 } }');
    const after = versionOf(directory);

    expect(after.hash).not.toBe(before.hash);
    expect(after.fileHashes).toEqual({
        ...before.fileHashes,
        "chat.json": hashOf('{ "world": { "keep": 50 } }'),
    });
    expect(after.idManifest).toMatchObject({ "chat.json": [] });
});

it("gives a pack another hash when only its version changes", async () => {
    const directory = await fixtureCopy();
    await writePackInfo(directory, { version: "1" });
    const one = versionOf(directory);
    await writePackInfo(directory, { version: "2" });

    expect(one).toMatchObject({ packId: "fixture", version: "1" });
    expect(versionOf(directory).hash).not.toBe(one.hash);
});

it("gives a pack another hash when entries move to another file", async () => {
    const directory = await fixtureCopy();
    const asFile = versionOf(directory);
    await mkdir(join(directory, "units"));
    await rename(join(directory, "units.json"), join(directory, "units/all.json"));
    const asFolder = versionOf(directory);

    expect(asFolder.fileHashes["units/all.json"]).toBe(asFile.fileHashes["units.json"]);
    expect(asFolder.idManifest["units/all.json"]).toEqual(asFile.idManifest["units.json"]);
    expect(asFolder.hash).not.toBe(asFile.hash);
});

it("ignores files that aren't part of the pack", async () => {
    const directory = await fixtureCopy();
    const before = versionOf(directory);
    await writeFile(join(directory, "README.md"), "notes");
    await writeFile(join(directory, "notes.json"), "{}");

    expect(versionOf(directory)).toEqual(before);
});

it("lists the ids of every content file", async () => {
    const directory = await createPack({
        resources: [{ id: "food", defaultStorage: 100 }],
        buildings: [],
        items: [{ id: "token", effect: { type: "resources", amounts: { food: 1 } } }],
        map: {
            width: 10,
            height: 10,
            secondsPerTile: 1,
            nodes: [
                {
                    id: "field",
                    resource: "food",
                    amount: 1,
                    ratePerHour: 1,
                    x: 0,
                    y: 0,
                    respawnSeconds: 1,
                },
            ],
        },
        base: { allianceRanks: [{ id: "member" }], allianceTitles: [{ id: "officer", seats: 1 }] },
        profile: { avatars: [{ id: "plain", default: true }], frames: [{ id: "gold" }] },
        matches: [{ id: "week", victoryPoints: [1] }],
        vip: { levels: [{ points: 0 }] },
        time: { weekStartsOn: "sunday" },
        drops: [{ id: "egg", entries: [{ id: "food", weight: 1, reward: {} }] }],
        commanders: [{ id: "warden", slots: ["leader"] }],
    });
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await mkdir(join(directory, "roles"));
    await writeFile(join(directory, "roles/a.json"), '{ "id": "scout" }');
    await writeFile(join(directory, "roles/b.json"), '[{ "id": "smith" }, { "id": "miner" }]');

    expect(versionOf(directory).idManifest).toEqual({
        "resources.json": ["food"],
        "buildings.json": [],
        "items.json": ["token"],
        "map.json": ["nodes.field"],
        "base.json": ["allianceRanks.member", "allianceTitles.officer"],
        "profile.json": ["avatars.plain", "frames.gold"],
        "matches.json": ["week"],
        "vip.json": [],
        "time.json": [],
        "drops.json": ["egg"],
        "commanders.json": ["warden"],
        "roles/a.json": ["scout"],
        "roles/b.json": ["smith", "miner"],
    });
    expect(versionOf(await fixtureCopy()).idManifest["quests.json"]).toContain("daily-drills");
});
