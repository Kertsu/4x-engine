import { expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }, { buildSeconds: 1 }] }],
};

it("leaves chat off without chat.json, and each kind off that it doesn't list", () => {
    expect(parseContentPack(files).chat).toBeUndefined();
    expect(parseContentPack({ ...files, chat: {} }).chat).toEqual({});
    expect(parseContentPack({ ...files, chat: { world: {} } }).chat).toEqual({
        world: { maxLength: 500, postIntervalSeconds: 5, keep: 200 },
    });
});

it("makes a base wait 5 seconds between posts in any kind unless the pack says otherwise", () => {
    const chat = parseContentPack({ ...files, chat: { world: {}, alliance: {}, direct: {} } }).chat;
    expect(chat?.world?.postIntervalSeconds).toBe(5);
    expect(chat?.alliance?.postIntervalSeconds).toBe(5);
    expect(chat?.direct?.postIntervalSeconds).toBe(5);

    const none = { postIntervalSeconds: 0 };
    const noWait = { world: none, alliance: none, direct: none };
    const opened = parseContentPack({ ...files, chat: noWait }).chat;
    expect(opened?.world?.postIntervalSeconds).toBe(0);
    expect(opened?.alliance?.postIntervalSeconds).toBe(0);
    expect(opened?.direct?.postIntervalSeconds).toBe(0);
});

it("keeps 200 world, 500 alliance and 200 direct messages unless the pack says otherwise", () => {
    const chat = parseContentPack({ ...files, chat: { world: {}, alliance: {}, direct: {} } }).chat;
    expect(chat?.world?.keep).toBe(200);
    expect(chat?.alliance?.keep).toBe(500);
    expect(chat?.direct?.keep).toBe(200);

    const settings = {
        maxLength: 2000,
        postIntervalSeconds: 30,
        keep: 5000,
        requires: { levels: [{ buildingId: "hall", level: 2 }] },
    };
    expect(parseContentPack({ ...files, chat: { alliance: settings } }).chat).toEqual({
        alliance: settings,
    });
});

it.each([
    [{ whisper: {} }, /Unrecognized key.*whisper/],
    [{ direct: { keep: 5001 } }, /keep/],
    [{ direct: { requires: { vipLevel: 1 } } }, /chat.direct.requires.vipLevel/],
    [{ world: { slowMode: 5 } }, /Unrecognized key.*slowMode/],
    [{ world: { maxLength: 0 } }, /maxLength/],
    [{ world: { maxLength: 2001 } }, /maxLength/],
    [{ world: { maxLength: 1.5 } }, /maxLength/],
    [{ alliance: { keep: 0 } }, /keep/],
    [{ alliance: { keep: 5001 } }, /keep/],
    [{ world: { postIntervalSeconds: -1 } }, /postIntervalSeconds/],
    [{ world: { requires: { levels: [{ buildingId: "tower", level: 1 }] } } }, /tower/],
    [{ alliance: { requires: { vipLevel: 1 } } }, /chat.alliance.requires.vipLevel/],
    [{ world: { requires: { minLevel: 1 } } }, /Unrecognized key.*minLevel/],
])("refuses chat.json %j", (chat, error) => {
    expect(() => parseContentPack({ ...files, chat })).toThrow(error);
});
