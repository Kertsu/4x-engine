import { describe, expect, it } from "vitest";

import {
    clientFloorOf,
    compareClientVersions,
    parseClientPlatform,
    parseClientVersion,
    requireClientFloor,
    type ClientVersion,
    type PackInfo,
} from "../src/index.js";

function version(text: string): ClientVersion {
    const parsed = parseClientVersion(text);
    expect(parsed, text).not.toBeNull();

    return parsed!;
}

const compare = (a: string, b: string) => Math.sign(compareClientVersions(version(a), version(b)));

describe("a client version", () => {
    it.each([
        ["1.10.0", "1.9.9", 1],
        ["1.9.9", "1.10.0", -1],
        ["1.4", "1.4.0", 0],
        ["1.4.0", "1.4", 0],
        ["1.4.0.0.0", "1.4", 0],
        ["1.4.0.0.1", "1.4", 1],
        ["1.4.0+321", "1.4.0", 0],
        ["1.4.0+321", "1.4.0+999", 0],
        ["01.04", "1.4", 0],
        ["0", "0.0.0", 0],
        ["2", "1.99.99.99", 1],
        ["1.2.3.4.5.6", "1.2.3.4.5.7", -1],
        // Past what a number holds exactly: as numbers, both are 9007199254740992.
        ["9007199254740993", "9007199254740992", 1],
        ["1.123456789012345678901234567891", "1.123456789012345678901234567890", 1],
        ["99999999999999999999999999999999", "100000000000000000000000000000.0", 1],
    ])("%s compared with %s is %i", (a, b, expected) => {
        expect(compare(a, b)).toBe(expected);
    });

    it("keeps its text as written", () => {
        expect(version("01.4.0+321")).toEqual({ text: "01.4.0+321", numbers: ["1", "4", "0"] });
    });

    it("may have 32 characters, build metadata included", () => {
        expect(parseClientVersion("1.".repeat(15) + "10")).not.toBeNull();
        expect(parseClientVersion("1.4.0+" + "b".repeat(26))).not.toBeNull();
    });

    it.each([
        ["empty", ""],
        ["33 characters", "1.".repeat(16) + "1"],
        ["33 characters with build metadata", "1.4.0+" + "b".repeat(27)],
        ["a v before it", "v1.4"],
        ["a pre-release", "1.4.0-beta"],
        ["a space inside", "1. 4"],
        ["a space around it", " 1.4"],
        ["two of them", "1.4.0, 1.4.0"],
        ["a dot at the end", "1.4."],
        ["a dot at the start", ".4"],
        ["two dots", "1..4"],
        ["no build metadata after +", "1.4+"],
        ["build metadata with a space", "1.4+a b"],
        ["a letter", "1.4a"],
        ["digits of another script", "١.٤"],
    ])("isn't one when %s", (_, text) => {
        expect(parseClientVersion(text)).toBeNull();
    });
});

describe("a client platform", () => {
    it.each([
        ["ios", "ios"],
        ["iOS", "ios"],
        ["ANDROID", "android"],
        ["Web", "web"],
        ["other", "other"],
    ])("reads %s", (text, platform) => {
        expect(parseClientPlatform(text)).toBe(platform);
    });

    it.each(["", "windows", "ios ", "i os", "ios,ios"])("isn't %j", (text) => {
        expect(parseClientPlatform(text)).toBeNull();
    });
});

const info = (minClientVersion: PackInfo["minClientVersion"]): PackInfo => ({
    id: "game",
    version: "1",
    serverOnly: [],
    minClientVersion,
});

describe("the floor", () => {
    const floor = clientFloorOf(info({ ios: "1.4.0", android: "2.0+7" }));
    const check = (platform: "ios" | "android" | "web" | "other", text: string) => () =>
        requireClientFloor(floor, platform, version(text));

    it("refuses an older app with the floor as the pack wrote it", () => {
        expect(check("ios", "1.3.99")).toThrow(
            expect.objectContaining({
                code: "CLIENT_UPDATE_REQUIRED",
                kind: "update_required",
                details: { platform: "ios", minVersion: "1.4.0" },
            })
        );
        expect(check("android", "1.99")).toThrow(
            expect.objectContaining({ details: { platform: "android", minVersion: "2.0+7" } })
        );
    });

    it("lets the floor itself and newer apps through", () => {
        for (const text of ["1.4", "1.4.0", "1.4.0+1", "1.4.1", "1.10", "2"]) {
            expect(check("ios", text), text).not.toThrow();
        }
        expect(check("android", "2")).not.toThrow();
    });

    it("lets every version through on a platform without one", () => {
        expect(check("web", "0")).not.toThrow();
        expect(check("other", "0")).not.toThrow();
    });

    it("is empty without minClientVersion", () => {
        expect(clientFloorOf(info({}))).toEqual({});
    });

    it("refuses a version pack.json validation wouldn't let through", () => {
        expect(() => clientFloorOf(info({ ios: "v1" }))).toThrow(
            expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
        );
    });
});
