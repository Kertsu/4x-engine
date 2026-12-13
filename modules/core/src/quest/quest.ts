import type { Colony } from "../colony/colony.js";
import { unmetRequirements, type Requirement } from "../colony/requirements.js";
import { clawBackRewards, type CountRewardCredit, type RewardClawback } from "../colony/reward.js";
import type { ContentPack, QuestDef, QuestPack, QuestStep } from "../content/content-pack.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
import { questPeriod, type QuestPeriod } from "./quest-period.js";

export type QuestProgress = QuestPeriod & {
    questId: string;
    /** Count points by step index. Reach steps use the colony's current state instead. */
    points: Record<number, number>;
    claimedSteps: Array<number>;
    stepCredits: Record<number, CountRewardCredit>;
    /** When the last step was claimed; earlier facts cannot use this progress to unlock a quest. */
    completedAt: Date | null;
};

export type QuestContribution = Pick<QuestProgress, "questId" | "periodStart" | "points">;

type QuestStepStatus = (
    | (Extract<QuestStep, { count: unknown }> & { points: number })
    | (Extract<QuestStep, { reach: unknown }> & { unmet: Array<Requirement> })
) & {
    reached: boolean;
    claimed: boolean;
};

export type QuestStatus = {
    questId: string;
    reset: QuestDef["reset"];
    periodStart: Date | null;
    resetsAt: Date | null;
    after?: string;
    locked: boolean;
    unmet: Array<Requirement>;
    steps: Array<QuestStepStatus>;
};

/** What the colony sees of its quests at `now`, in pack order. The colony is already settled. */
export function questStatuses(pack: ContentPack, colony: Colony, now: Date): Array<QuestStatus> {
    return pack.quests.quests.map((quest) => questStatus(pack.quests, colony, quest, now));
}

export function questStatus(
    quests: QuestPack,
    colony: Colony,
    quest: QuestDef,
    at: Date
): QuestStatus {
    const progress = progressOf(quests, colony, quest, at);
    const { locked, unmet } = questGate(colony, quest, at);

    return {
        questId: quest.id,
        reset: quest.reset,
        periodStart: progress.periodEnd === null ? null : progress.periodStart,
        resetsAt: progress.periodEnd,
        after: quest.after,
        locked,
        unmet,
        steps: quest.steps.map((step, index) => {
            const claimed = progress.claimedSteps.includes(index);
            if ("count" in step) {
                const points = progress.points[index] ?? 0;
                return { ...step, points, reached: points >= step.target, claimed };
            }
            const unmetReach = unmetRequirements(colony, step.reach);
            return {
                ...step,
                unmet: unmetReach,
                reached: !locked && unmetReach.length === 0,
                claimed,
            };
        }),
    };
}

function questGate(colony: Colony, quest: QuestDef, at: Date) {
    const unmet = unmetRequirements(colony, quest.requires);
    const waitingForPredecessor =
        quest.after !== undefined &&
        !colony.questProgress.some(
            ({ questId, periodEnd, completedAt }) =>
                questId === quest.after &&
                periodEnd === null &&
                completedAt !== null &&
                completedAt <= at
        );

    return { locked: unmet.length > 0 || waitingForPredecessor, unmet };
}

/** Scores each matching count step in the period containing the fact. */
export function recordQuestFact(quests: QuestPack, colony: Colony, fact: Fact) {
    let current = colony;
    const contributions: Array<QuestContribution> = [];
    for (const quest of quests.quests) {
        const scored = quest.steps.flatMap((step, index) => {
            const points = "count" in step ? pointsForFact(step.count, fact) : 0;
            return points > 0 ? [{ index, points }] : [];
        });
        if (scored.length === 0 || questGate(colony, quest, fact.occurredAt).locked) {
            continue;
        }

        const progress = progressOf(quests, current, quest, fact.occurredAt);
        const points = { ...progress.points };
        const added: QuestContribution["points"] = {};
        for (const score of scored) {
            points[score.index] = (points[score.index] ?? 0) + score.points;
            added[score.index] = score.points;
        }
        contributions.push({ questId: quest.id, periodStart: progress.periodStart, points: added });
        current = withQuestProgress(current, { ...progress, points });
    }
    return { colony: current, contributions };
}

/** Reverses saved progress in current periods and recovers any steps it disqualifies. */
export function retractQuestProgress(
    colony: Colony,
    contributions: Array<QuestContribution>,
    at: Date
): RewardClawback {
    const credits: Array<CountRewardCredit> = [];
    const questProgress = colony.questProgress.map((progress) => {
        if (
            at < progress.periodStart ||
            (progress.periodEnd !== null && at >= progress.periodEnd)
        ) {
            return progress;
        }
        const contribution = contributions.find((entry) => samePeriod(entry, progress));
        if (!contribution) {
            return progress;
        }

        const points = { ...progress.points };
        const stepCredits = { ...progress.stepCredits };
        for (const [index, removed] of Object.entries(contribution.points)) {
            const step = Number(index);
            points[step] = Math.max(0, (points[step] ?? 0) - removed);
            const credit = stepCredits[step];
            if (credit && points[step] < credit.target) {
                credits.push(credit);
                delete stepCredits[step];
            }
        }
        const claimedSteps = progress.claimedSteps.filter(
            (step) => !progress.stepCredits[step] || stepCredits[step] !== undefined
        );
        return { ...progress, points, stepCredits, claimedSteps };
    });
    return clawBackRewards({ ...colony, questProgress }, credits);
}

export function progressOf(
    quests: QuestPack,
    colony: Colony,
    quest: QuestDef,
    at: Date
): QuestProgress {
    const period = questPeriod(quest.reset, quests.reset, at);
    const key = { questId: quest.id, ...period };

    return (
        colony.questProgress.find((progress) => samePeriod(progress, key)) ?? {
            ...key,
            points: {},
            claimedSteps: [],
            stepCredits: {},
            completedAt: null,
        }
    );
}

export function withQuestProgress(colony: Colony, progress: QuestProgress): Colony {
    return {
        ...colony,
        questProgress: [
            ...colony.questProgress.filter((existing) => !samePeriod(existing, progress)),
            progress,
        ],
    };
}

function samePeriod(
    left: Pick<QuestProgress, "questId" | "periodStart">,
    right: Pick<QuestProgress, "questId" | "periodStart">
): boolean {
    return (
        left.questId === right.questId && left.periodStart.getTime() === right.periodStart.getTime()
    );
}
