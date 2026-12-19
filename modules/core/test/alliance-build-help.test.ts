import { describe, expect, it } from "vitest";

import {
    foundBase,
    helpBuildUpgrade,
    parseContentPack,
    requestBuildHelp,
    settle,
    startResearch,
    startUpgrade,
    useItem,
} from "../src/index.js";

const files = {
    resources: [{ id: "resource", starting: 0, defaultStorage: 1000 }],
    buildings: [
        {
            id: "producer",
            startingLevel: 1,
            levels: [
                { buildSeconds: 0, productionPerHour: { resource: 360 } },
                { buildSeconds: 60, productionPerHour: { resource: 720 } },
                { buildSeconds: 60 },
            ],
        },
        { id: "storage", levels: [{ buildSeconds: 120 }] },
        {
            id: "workshop",
            levels: [
                { buildSeconds: 10, buildHelpBonusSeconds: 3 },
                { buildSeconds: 10, buildHelpBonusSeconds: 5 },
                { buildSeconds: 10 },
            ],
        },
        { id: "office", levels: [{ buildSeconds: 10, buildHelpBonusSeconds: 7 }] },
    ],
    items: [
        { id: "speedup", effect: { type: "speedup", queue: "build", seconds: 60 } },
        {
            id: "build-boost",
            effect: { type: "perk", group: "build", seconds: 10, buildHelpBonusSeconds: 5 },
        },
        {
            id: "large-build-boost",
            effect: { type: "perk", group: "build", seconds: 60, buildHelpBonusSeconds: 11 },
        },
        {
            id: "support-boost",
            effect: { type: "perk", seconds: 20, buildHelpBonusSeconds: 7 },
        },
        { id: "queue-perk", effect: { type: "perk", seconds: 20, grants: { buildQueues: 1 } } },
    ],
    research: [
        {
            id: "help-a",
            levels: [
                { researchSeconds: 10, buildHelpBonusSeconds: 10 },
                { researchSeconds: 10, buildHelpBonusSeconds: 20 },
                { researchSeconds: 10 },
            ],
        },
        { id: "help-b", levels: [{ researchSeconds: 10, buildHelpBonusSeconds: 5 }] },
    ],
};
const settings = { secondsPerHelp: 30, maxHelpers: 1 };
const packWith = (allianceBuildHelp?: unknown) =>
    parseContentPack({ ...files, base: { allianceBuildHelp, grants: { buildQueues: 2 } } });
const pack = packWith(settings);
const at = (seconds: number) => new Date(seconds * 1000);
const target = { buildingId: "producer", targetLevel: 2 };
const original = { requestId: "request-1", requesterMembershipId: "membership-1" };
const replacement = { requestId: "request-2", requesterMembershipId: "membership-2" };
const owner = foundBase(pack, { id: "owner", accountId: "account", homeWorldId: "world" }, at(0));
const building = startUpgrade(pack, owner, { id: "job", buildingId: target.buildingId }, at(0));
const requested = requestBuildHelp(pack, building, target, original, at(0)).base;

describe("alliance build help settings", () => {
    it("is opt-in and accepts positive whole settings", () => {
        expect(packWith().base.allianceBuildHelp).toBeUndefined();
        expect(pack.base.allianceBuildHelp).toEqual(settings);
        expect(() =>
            helpBuildUpgrade(packWith(), requested, original.requestId, "helper", at(0))
        ).toThrow(expect.objectContaining({ code: "ALLIANCE_BUILD_HELP_DISABLED" }));
    });

    it.each([
        null,
        {},
        { secondsPerHelp: 30 },
        { maxHelpers: 1 },
        { ...settings, secondsPerHelp: 0 },
        { ...settings, secondsPerHelp: "30" },
        { ...settings, maxHelpers: -1 },
        { ...settings, maxHelpers: 1.5 },
        { ...settings, training: true },
    ])("rejects invalid settings %j", (value) => {
        expect(() => packWith(value)).toThrow(
            expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
        );
    });

    it.each([0, -1, 1.5, "10", null])("rejects invalid research bonuses %j", (bonus) => {
        expect(() =>
            parseContentPack({
                ...files,
                research: [
                    { id: "help", levels: [{ researchSeconds: 10, buildHelpBonusSeconds: bonus }] },
                ],
            })
        ).toThrow(expect.objectContaining({ code: "INVALID_CONTENT_PACK" }));
    });

    it.each([0, -1, 1.5, "5", null])("rejects invalid building bonuses %j", (bonus) => {
        expect(() =>
            parseContentPack({
                ...files,
                buildings: [
                    {
                        id: "workshop",
                        levels: [{ buildSeconds: 10, buildHelpBonusSeconds: bonus }],
                    },
                ],
            })
        ).toThrow(expect.objectContaining({ code: "INVALID_CONTENT_PACK" }));
    });

    it("accepts a build help bonus as the only perk effect", () => {
        const effect = { type: "perk", seconds: 10, buildHelpBonusSeconds: 5 };
        const perkPack = parseContentPack({ ...files, items: [{ id: "boost", effect }] });
        expect(perkPack.items).toMatchObject([{ id: "boost", effect }]);
    });

    it.each([0, -1, 1.5, "5", null])("rejects invalid perk bonuses %j", (bonus) => {
        const effect = { type: "perk", seconds: 10, buildHelpBonusSeconds: bonus };
        expect(() => parseContentPack({ ...files, items: [{ id: "boost", effect }] })).toThrow(
            expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
        );
    });

    it("does not enable build help from research alone", () => {
        const disabled = packWith();
        const researching = startResearch(
            disabled,
            requested,
            { id: "job", researchId: "help-a" },
            at(0)
        );
        const researched = settle(disabled, researching, at(10));
        expect(researched.research).toEqual({ "help-a": 1 });
        expect(() =>
            helpBuildUpgrade(disabled, researched, original.requestId, "helper", at(10))
        ).toThrow(expect.objectContaining({ code: "ALLIANCE_BUILD_HELP_DISABLED" }));
    });

    it("does not enable build help from buildings alone", () => {
        const built = { ...requested, buildings: { ...requested.buildings, workshop: [2] } };
        expect(() =>
            helpBuildUpgrade(packWith(), built, original.requestId, "helper", at(0))
        ).toThrow(expect.objectContaining({ code: "ALLIANCE_BUILD_HELP_DISABLED" }));
    });

    it("does not enable build help from an active perk alone", () => {
        const disabled = packWith();
        const stocked = { ...requested, items: { "build-boost": 1 } };
        const perked = useItem(disabled, stocked, "build-boost", at(0)).base;
        expect(() =>
            helpBuildUpgrade(disabled, perked, original.requestId, "helper", at(0))
        ).toThrow(expect.objectContaining({ code: "ALLIANCE_BUILD_HELP_DISABLED" }));
    });
});

describe("alliance build help", () => {
    it("targets one exact level among parallel builds and leaves other jobs alone", () => {
        const parallel = startUpgrade(
            pack,
            requested,
            { id: "storage-job", buildingId: "storage" },
            at(0)
        );
        expect(() =>
            requestBuildHelp(pack, parallel, { ...target, targetLevel: 3 }, replacement, at(0))
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_ACTIVE_UPGRADE" }));
        const helped = helpBuildUpgrade(pack, parallel, original.requestId, "helper", at(0));
        expect(helped.buildQueue).toEqual([
            {
                ...requested.buildQueue[0],
                endsAt: at(30),
                help: { ...original, helperBaseIds: ["helper"] },
            },
            parallel.buildQueue[1],
        ]);
        expect(() =>
            requestBuildHelp(pack, helped, target, { ...original, requestId: "duplicate" }, at(0))
        ).toThrow(expect.objectContaining({ code: "BUILD_HELP_ALREADY_REQUESTED" }));
    });

    it("completes no earlier than the help; production uses the old level until then", () => {
        const settled = settle(pack, requested, at(45));
        const helped = helpBuildUpgrade(pack, settled, original.requestId, "helper", at(45));
        expect(helped.buildQueue).toEqual([]);
        expect(helped.buildings.producer).toEqual([2]);
        expect(helped.resources.resource).toBeCloseTo(4.5);
        expect(settle(pack, helped, at(55)).resources.resource).toBeCloseTo(6.5);
    });

    it.each([
        { level: 2, endsAt: at(5) },
        { level: 3, endsAt: at(25) },
    ])("adds current research bonuses only (help-a level $level)", ({ level, endsAt }) => {
        const researched = { ...requested, research: { "help-a": level, "help-b": 1 } };
        const helped = helpBuildUpgrade(pack, researched, original.requestId, "helper", at(0));
        expect(helped.buildQueue[0].endsAt).toEqual(endsAt);
    });

    it.each([
        { level: 1, endsAt: at(10) },
        { level: 2, endsAt: at(8) },
        { level: 3, endsAt: at(13) },
    ])(
        "stacks current building levels with research (workshop level $level)",
        ({ level, endsAt }) => {
            const built = {
                ...requested,
                buildings: { ...requested.buildings, workshop: [level], office: [1] },
                research: { "help-a": 1 },
            };
            const helped = helpBuildUpgrade(pack, built, original.requestId, "helper", at(0));
            expect(helped.buildQueue[0].endsAt).toEqual(endsAt);
        }
    );

    it("uses a newly settled research bonus only on subsequent helps", () => {
        const multiHelpPack = packWith({ ...settings, maxHelpers: 2 });
        const upgrade = startUpgrade(
            multiHelpPack,
            owner,
            { id: "storage-job", buildingId: "storage" },
            at(0)
        );
        const requestedUpgrade = requestBuildHelp(
            pack,
            upgrade,
            { buildingId: "storage", targetLevel: 1 },
            original,
            at(0)
        ).base;
        const researching = startResearch(
            multiHelpPack,
            requestedUpgrade,
            { id: "job", researchId: "help-a" },
            at(0)
        );
        const firstHelp = helpBuildUpgrade(
            multiHelpPack,
            settle(multiHelpPack, researching, at(9)),
            original.requestId,
            "first-helper",
            at(9)
        );
        expect(firstHelp.buildQueue[0].endsAt).toEqual(at(90));

        const researched = settle(multiHelpPack, firstHelp, at(10));
        expect(researched.research).toEqual({ "help-a": 1 });
        expect(researched.buildQueue[0].endsAt).toEqual(at(90));
        const secondHelp = helpBuildUpgrade(
            multiHelpPack,
            researched,
            original.requestId,
            "second-helper",
            at(10)
        );
        expect(secondHelp.buildQueue[0].endsAt).toEqual(at(50));
    });

    it("stacks active bonuses from distinct perk groups; omitted bonuses add zero", () => {
        const stocked = {
            ...requested,
            items: { "build-boost": 1, "support-boost": 1, "queue-perk": 1 },
        };
        const boosted = useItem(pack, stocked, "build-boost", at(0)).base;
        const supported = useItem(pack, boosted, "support-boost", at(0)).base;
        const perked = useItem(pack, supported, "queue-perk", at(0)).base;

        const helped = helpBuildUpgrade(pack, perked, original.requestId, "helper", at(0));
        expect(helped.buildQueue[0].endsAt).toEqual(at(18));
    });

    it("uses only the replacement perk until its exact expiry", () => {
        const multiHelpPack = packWith({ ...settings, maxHelpers: 2 });
        const stocked = { ...owner, items: { "large-build-boost": 1, "build-boost": 1 } };
        const upgrade = startUpgrade(
            multiHelpPack,
            stocked,
            { id: "storage-job", buildingId: "storage" },
            at(0)
        );
        const requestedUpgrade = requestBuildHelp(
            pack,
            upgrade,
            { buildingId: "storage", targetLevel: 1 },
            original,
            at(0)
        ).base;
        const boosted = useItem(multiHelpPack, requestedUpgrade, "large-build-boost", at(0)).base;
        expect(boosted.buildQueue[0].endsAt).toEqual(at(120));
        const replaced = useItem(multiHelpPack, boosted, "build-boost", at(1)).base;
        expect(replaced.buildQueue[0].endsAt).toEqual(at(120));

        const first = helpBuildUpgrade(multiHelpPack, replaced, original.requestId, "first", at(1));
        expect(first.buildQueue[0].endsAt).toEqual(at(85));

        const expired = settle(multiHelpPack, first, at(11));
        expect(expired.buildQueue[0].endsAt).toEqual(at(85));
        const second = helpBuildUpgrade(
            multiHelpPack,
            expired,
            original.requestId,
            "second",
            at(11)
        );
        expect(second.buildQueue[0].endsAt).toEqual(at(55));
    });

    it("keeps the per-upgrade cap and helper identity when a different stint requests help", () => {
        expect(() =>
            helpBuildUpgrade(pack, requested, original.requestId, owner.id, at(0))
        ).toThrow(expect.objectContaining({ code: "BUILD_HELP_SELF" }));
        const helped = helpBuildUpgrade(pack, requested, original.requestId, "helper", at(0));
        const renewed = requestBuildHelp(pack, helped, target, replacement, at(0)).base;
        expect(() => helpBuildUpgrade(pack, renewed, original.requestId, "helper", at(0))).toThrow(
            expect.objectContaining({ code: "UNKNOWN_BUILD_HELP_REQUEST" })
        );
        expect(() =>
            helpBuildUpgrade(pack, renewed, replacement.requestId, "helper", at(0))
        ).toThrow(expect.objectContaining({ code: "BUILD_HELP_ALREADY_GIVEN" }));
        expect(() =>
            helpBuildUpgrade(pack, renewed, replacement.requestId, "another-helper", at(0))
        ).toThrow(expect.objectContaining({ code: "BUILD_HELP_LIMIT_REACHED" }));
    });

    it("does not carry help or stale IDs into a successor started at the same instant", () => {
        const spedUp = useItem(pack, { ...requested, items: { speedup: 1 } }, "speedup", at(0), {
            target: { queue: "build", jobId: "job" },
        }).base;
        const successor = startUpgrade(
            pack,
            spedUp,
            { id: "successor", buildingId: target.buildingId },
            at(0)
        );
        expect(successor.buildQueue).toEqual([
            {
                id: "successor",
                buildingId: target.buildingId,
                slot: 0,
                targetLevel: 3,
                startedAt: at(0),
                endsAt: at(60),
            },
        ]);
        expect(() => requestBuildHelp(pack, successor, target, replacement, at(0))).toThrow(
            expect.objectContaining({ code: "UNKNOWN_ACTIVE_UPGRADE" })
        );
        expect(() =>
            helpBuildUpgrade(pack, successor, original.requestId, "helper", at(0))
        ).toThrow(expect.objectContaining({ code: "UNKNOWN_BUILD_HELP_REQUEST" }));
    });
});
