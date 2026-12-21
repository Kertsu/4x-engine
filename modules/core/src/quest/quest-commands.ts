import type { Base } from "../base/base.js";
import { creditRewards, type RewardCredit } from "../base/reward.js";
import { hasStarted } from "../content/available-from.js";
import type { ContentPack, QuestDef } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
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
 * Throws `UNKNOWN_QUEST` or `UNKNOWN_STEP` for an unknown id or index, `QUEST_UNAVAILABLE` before
 * the quest's `availableFrom`, `QUEST_LOCKED` when the quest is locked, `ALREADY_CLAIMED` for a
 * repeat claim, or `STEP_NOT_REACHED` before the goal.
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
    if (!hasStarted(quest, at)) {
        throw QuestErrors.QUEST_UNAVAILABLE(`quest "${questId}" isn't available yet`);
    }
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

    const claim = {
        kind: "quest.claimed" as const,
        attributes: { questId, step: stepIndex, activity: step.activity },
    };
    const progress = progressOf(pack, base, quest, at);
    const claimedSteps = [...progress.claimedSteps, stepIndex];
    const completes = progress.completedAt === null && claimedSteps.length === quest.steps.length;
    const { base: paid, ...credit } = creditRewards(pack, base, [step.reward]);
    const claimedProgress = {
        ...progress,
        claimedSteps,
        stepCredits:
            "count" in step
                ? { ...progress.stepCredits, [stepIndex]: { ...credit, target: step.target } }
                : progress.stepCredits,
        completedAt: completes ? now : progress.completedAt,
    };
    // Check the later gate with this claim in place: it may complete a quest the other needs.
    const claimed = withQuestProgress(paid, claimedProgress);
    const occurredAt = claimTime(pack, claimed, quest, claim, now, at);
    const completed =
        completes && occurredAt > now
            ? withQuestProgress(claimed, { ...claimedProgress, completedAt: occurredAt })
            : claimed;
    const scored = recordBaseFact(pack, completed, { ...claim, occurredAt });

    return { ...credit, base: scored, quest: questStatus(pack, scored, quest, at) };
}

/**
 * Use the effective time across a launch this claim can affect; otherwise keep local time. A
 * retired quest scores no claim, so it moves no time.
 */
function claimTime(
    pack: ContentPack,
    claimed: Base,
    quest: QuestDef,
    claim: Pick<Fact, "kind" | "attributes">,
    now: Date,
    at: Date
): Date {
    if (now >= at) {
        return now;
    }
    const crossesLaunch = (candidate: QuestDef) =>
        !hasStarted(candidate, now) && hasStarted(candidate, at);
    return crossesLaunch(quest) ||
        pack.quests.quests.some(
            (candidate) =>
                !isRetired(candidate) &&
                crossesLaunch(candidate) &&
                candidate.steps.some(
                    (step) => "count" in step && pointsForFact(step.count, claim) > 0
                ) &&
                !questStatus(pack, claimed, candidate, at).locked
        )
        ? at
        : now;
}
