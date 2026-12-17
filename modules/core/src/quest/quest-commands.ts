import type { Base } from "../base/base.js";
import { creditRewards, type RewardCredit } from "../base/reward.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { QuestErrors } from "./quest-errors.js";
import {
    progressOf,
    questStatus,
    questTime,
    withQuestProgress,
    type QuestStatus,
} from "./quest.js";

export type QuestCredit = RewardCredit & { quest: QuestStatus };

/**
 * Claims a reached step on a base already settled to `now`.
 * Throws `UNKNOWN_QUEST` or `UNKNOWN_STEP` for an unknown id or index, `QUEST_LOCKED` when the
 * quest is locked, `ALREADY_CLAIMED` for a repeat claim, or `STEP_NOT_REACHED` before the goal.
 */
export function claimQuestStep(
    pack: ContentPack,
    base: Base,
    questId: string,
    stepIndex: number,
    now: Date
): QuestCredit {
    const quest = pack.quests.quests.find((candidate) => candidate.id === questId);
    if (!quest) {
        throw QuestErrors.UNKNOWN_QUEST(`unknown quest "${questId}"`);
    }

    // On a server that is behind, the claim counts in the period the base was settled in.
    const at = questTime(base, now);
    const status = questStatus(pack, base, quest, at);
    const step = status.steps[stepIndex];
    if (!step) {
        throw QuestErrors.UNKNOWN_STEP(`unknown step ${stepIndex} for quest "${questId}"`);
    }
    if (status.locked) {
        throw QuestErrors.QUEST_LOCKED();
    }
    if (step.claimed) {
        throw QuestErrors.ALREADY_CLAIMED();
    }
    if (!step.reached) {
        throw QuestErrors.STEP_NOT_REACHED();
    }

    const progress = progressOf(pack, base, quest, at);
    const claimedSteps = [...progress.claimedSteps, stepIndex];
    const { base: paid, ...credit } = creditRewards(pack, base, [step.reward]);
    const claimed = withQuestProgress(paid, {
        ...progress,
        claimedSteps,
        stepCredits:
            "count" in step
                ? { ...progress.stepCredits, [stepIndex]: { ...credit, target: step.target } }
                : progress.stepCredits,
        completedAt:
            progress.completedAt ?? (claimedSteps.length === quest.steps.length ? now : null),
    });
    const scored = recordBaseFact(pack, claimed, {
        kind: "quest.claimed",
        occurredAt: now,
        attributes: { questId, step: stepIndex, activity: step.activity },
    });

    return { ...credit, base: scored, quest: questStatus(pack, scored, quest, at) };
}
