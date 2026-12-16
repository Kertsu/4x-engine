import { describe, expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "supply", defaultStorage: 100 }], buildings: [] };
const reward = { resources: { supply: 1 } };
const countStep = { count: { on: "attack.won", points: 1 }, target: 1, reward };
const quest = (id: string, after?: string) => ({ id, after, reset: "none", steps: [countStep] });
const withQuests = (quests: Array<unknown>) => () =>
    parseContentPack({ ...files, quests: { quests } });

describe("quests in the pack", () => {
    it("is optional and parses a pack-wide reset and activity scoring", () => {
        expect(parseContentPack(files).quests).toEqual({
            reset: { offsetSeconds: 0, weekStartsOn: "monday" },
            quests: [],
        });

        const parsed = parseContentPack({
            ...files,
            quests: {
                reset: { offsetSeconds: 3600, weekStartsOn: "sunday" },
                quests: [
                    {
                        id: "chest",
                        reset: "daily",
                        steps: [
                            {
                                count: {
                                    on: "quest.claimed",
                                    points: { per: "activity", points: 1 },
                                },
                                target: 5,
                                reward,
                            },
                        ],
                    },
                ],
            },
        });
        expect(parsed.quests.reset).toEqual({ offsetSeconds: 3600, weekStartsOn: "sunday" });
        expect(parsed.quests.quests[0].steps[0]).toMatchObject({
            count: { where: {}, points: { per: "activity", each: 1 } },
            activity: 0,
        });
    });

    it.each([
        [{ on: "attack.lost", points: 1 }, /unknown fact kind "attack.lost"/],
        [{ on: "attack.won", where: { level: 2 }, points: 1 }, /not an attribute/],
        [{ on: "spawn.defeated", where: { level: "high" }, points: 1 }, /level is a number/],
        [{ on: "quest.claimed", points: { per: "questId", points: 1 } }, /number attribute/],
        [{ on: "attack.won", points: 1, scopes: { alliance: 2 } }, /scopes/],
    ])("rejects an invalid count rule: %j", (count, error) => {
        expect(withQuests([{ ...quest("task"), steps: [{ ...countStep, count }] }])).toThrow(error);
    });

    it("rejects unknown requirements and rewards and steps with more than one goal", () => {
        const unknown = {
            ...quest("task"),
            requires: [{ buildingId: "absent-building", level: 1 }],
            steps: [
                {
                    reach: [{ researchId: "absent-research", level: 1 }],
                    reward: { resources: { "absent-resource": 1 } },
                },
            ],
        };
        const parse = withQuests([unknown]);
        expect(parse).toThrow(/unknown building "absent-building"/);
        expect(parse).toThrow(/unknown research "absent-research"/);
        expect(parse).toThrow(/unknown resource "absent-resource"/);
        expect(withQuests([{ ...quest("task"), steps: [{ ...countStep, reach: [] }] }])).toThrow();
    });

    it("rejects duplicate ids, missing predecessors and cycles", () => {
        expect(withQuests([quest("same"), quest("same")])).toThrow(/duplicate quest "same"/);
        expect(withQuests([quest("next", "missing")])).toThrow(/unknown quest "missing"/);
        expect(withQuests([quest("self", "self")])).toThrow(/quest chain.*cycle/);
        expect(withQuests([quest("next", "last"), quest("last", "next")])).toThrow(
            /quest chain.*cycle/
        );
        expect(withQuests([quest("next", "last"), quest("last")])).not.toThrow();
    });

    it.each(["daily", "weekly"])("rejects a %s quest as a predecessor", (reset) => {
        expect(withQuests([quest("next", "previous"), { ...quest("previous"), reset }])).toThrow(
            expect.objectContaining({
                code: "INVALID_CONTENT_PACK",
                message: expect.stringMatching(
                    /quest "previous" must have reset: "none"\n\s*→ at quests\.quests\[0\]\.after/
                ),
            })
        );
    });

    it.each(["daily", "weekly"])("allows a %s quest after a permanent quest", (reset) => {
        expect(
            withQuests([{ ...quest("next", "previous"), reset }, quest("previous")])
        ).not.toThrow();
    });

    it("rejects a reset offset outside the UTC day or an unknown weekday", () => {
        for (const reset of [{ offsetSeconds: 86_400 }, { weekStartsOn: "tomorrow" }]) {
            expect(() => parseContentPack({ ...files, quests: { reset, quests: [] } })).toThrow(
                /reset/
            );
        }
    });
});
