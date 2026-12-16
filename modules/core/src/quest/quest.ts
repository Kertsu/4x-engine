import type { Base } from "../base/base.js";
import { unmetRequirements } from "../base/requirements.js";
import { clawBackRewards, type CountRewardCredit, type RewardClawback } from "../base/reward.js";
import type {
    ContentPack,
    QuestDef,
    QuestPack,
    QuestStep,
    Requirement,
} from "../content/content-pack.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
import { questPeriod, type QuestPeriod } from "./quest-period.js";

export type QuestProgress = QuestPeriod & {
    questId: string;
    /** Count points by step index. Reach steps use the base's current state instead. */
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

/** What the base sees of its quests at `now`, in pack order. The base is already settled. */
export function questStatuses(pack: ContentPack, base: Base, now: Date): Array<QuestStatus> {
    return pack.quests.quests.map((quest) => questStatus(pack.quests, base, quest, now));
}

export function questStatus(quests: QuestPack, base: Base, quest: QuestDef, at: Date): QuestStatus {
    const progress = progressOf(quests, base, quest, at);
    const { locked, unmet } = questGate(base, quest, at);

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
            const unmetReach = unmetRequirements(base, step.reach);
            return {
                ...step,
                unmet: unmetReach,
                reached: !locked && unmetReach.length === 0,
                claimed,
            };
        }),
    };
}

function questGate(base: Base, quest: QuestDef, at: Date) {
    const unmet = unmetRequirements(base, quest.requires);
    const waitingForPredecessor =
        quest.after !== undefined &&
        !base.questProgress.some(
            ({ questId, periodEnd, completedAt }) =>
                questId === quest.after &&
                periodEnd === null &&
                completedAt !== null &&
                completedAt <= at
        );

    return { locked: unmet.length > 0 || waitingForPredecessor, unmet };
}

/** Scores each matching count step in the period containing the fact. */
export function recordQuestFact(quests: QuestPack, base: Base, fact: Fact) {
    let current = base;
    const contributions: Array<QuestContribution> = [];
    for (const quest of quests.quests) {
        const scored = quest.steps.flatMap((step, index) => {
            const points = "count" in step ? pointsForFact(step.count, fact) : 0;
            return points > 0 ? [{ index, points }] : [];
        });
        if (scored.length === 0 || questGate(base, quest, fact.occurredAt).locked) {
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
    return { base: current, contributions };
}

/** Reverses saved progress in current periods and recovers any steps it disqualifies. */
export function retractQuestProgress(
    base: Base,
    contributions: Array<QuestContribution>,
    at: Date
): RewardClawback {
    const credits: Array<CountRewardCredit> = [];
    const questProgress = base.questProgress.map((progress) => {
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
    return clawBackRewards({ ...base, questProgress }, credits);
}

export function progressOf(
    quests: QuestPack,
    base: Base,
    quest: QuestDef,
    at: Date
): QuestProgress {
    const period = questPeriod(quest.reset, quests.reset, at);
    const key = { questId: quest.id, ...period };

    return (
        base.questProgress.find((progress) => samePeriod(progress, key)) ?? {
            ...key,
            points: {},
            claimedSteps: [],
            stepCredits: {},
            completedAt: null,
        }
    );
}

export function withQuestProgress(base: Base, progress: QuestProgress): Base {
    return {
        ...base,
        questProgress: [
            ...base.questProgress.filter((existing) => !samePeriod(existing, progress)),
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
