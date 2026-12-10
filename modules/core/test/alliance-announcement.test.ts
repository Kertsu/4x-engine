import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    createAlliance,
    createAllianceAnnouncement,
    joinAlliance,
    parseContentPack,
    requireAnnouncementPosting,
} from "../src/index.js";

const fixture = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, fixture), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
};
const now = new Date("2026-01-01T00:00:00Z");

describe("alliance announcement posting", () => {
    const draft = { id: "announcement", allianceId: "alliance", authorColonyId: "leader" };

    it("keeps the trimmed text literally and stamps it with server time", () => {
        expect(
            createAllianceAnnouncement({ ...draft, text: "  <notice>\nNext line  " }, now, null)
        ).toEqual({ ...draft, text: "<notice>\nNext line", postedAt: now });
    });

    it.each(["", " \t\n ", "text\0text"])("rejects invalid text %j", (text) => {
        expect(() => createAllianceAnnouncement({ ...draft, text }, now, null)).toThrow(
            expect.objectContaining({ code: "INVALID_ANNOUNCEMENT_TEXT" })
        );
    });

    it("allows 500 Unicode characters after trimming, but not 501", () => {
        const text = "🌍".repeat(500);
        expect(createAllianceAnnouncement({ ...draft, text: ` ${text} ` }, now, null).text).toBe(
            text
        );
        expect(() =>
            createAllianceAnnouncement({ ...draft, text: `${text}🌍` }, now, null)
        ).toThrow(expect.objectContaining({ code: "ANNOUNCEMENT_TOO_LONG" }));
    });

    it("blocks another post until exactly 60 seconds after the latest one", () => {
        const notice = { ...draft, text: "Notice" };
        const tooSoon = new Date(now.getTime() + 59_999);
        expect(() => createAllianceAnnouncement(notice, tooSoon, now)).toThrow(
            expect.objectContaining({ code: "ANNOUNCEMENT_RATE_LIMITED" })
        );
        const allowed = new Date(now.getTime() + 60_000);
        expect(createAllianceAnnouncement(notice, allowed, now).postedAt).toBe(allowed);
    });
});

describe("alliance announcement permissions", () => {
    const pack = parseContentPack(files);
    const founded = createAlliance({ id: "alliance", name: "Alliance" }, "leader", now);
    const joined = joinAlliance(pack, founded, "member", now);

    it("requires current membership and grants posting only to the leader", () => {
        expect(() => requireAnnouncementPosting(joined, "leader")).not.toThrow();
        expect(() => requireAnnouncementPosting(founded, "member")).toThrow(
            expect.objectContaining({ code: "NOT_IN_ALLIANCE" })
        );
        expect(() => requireAnnouncementPosting(joined, "member")).toThrow(
            expect.objectContaining({ code: "NOT_PERMITTED" })
        );
    });
});
