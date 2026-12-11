import type { Colony } from "../colony/colony.js";
import { unmetRequirements, type Requirement } from "../colony/requirements.js";
import type { ContentPack, QuestDef, QuestPack, QuestStep } from "../content/content-pack.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
import { questPeriod, type QuestPeriod } from "./quest-period.js";

export type QuestProgress = QuestPeriod & {
    questId: string;
    /** Count points by step index. Reach steps use the colony's current state instead. */
    points: Record<number, number>;
    claimedSteps: number[];
    /** When the last step was claimed; earlier facts cannot use this progress to unlock a quest. */
    completedAt: Date | null;
};

type QuestStepStatus = (
    | (Extract<QuestStep, { count: unknown }> & { points: number })
    | (Extract<QuestStep, { reach: unknown }> & { unmet: Requirement[] })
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
    unmet: Requirement[];
    steps: QuestStepStatus[];
};

/** What the colony sees of its quests at `now`, in pack order. The colony is already settled. */
export function questStatuses(pack: ContentPack, colony: Colony, now: Date): QuestStatus[] {
    return pack.quests.quests.map((quest) => questStatus(pack.quests, colony, quest, now));
}

export function questStatus(
    quests: QuestPack,
    colony: Colony,
    quest: QuestDef,
    at: Date
): QuestStatus {
    const progress = progressOf(quests, colony, quest, at);
    const { locked, unmet } = questGate(quests, colony, quest, at);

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

function questGate(quests: QuestPack, colony: Colony, quest: QuestDef, at: Date) {
    const unmet = unmetRequirements(colony, quest.requires);
    const previous =
        quest.after === undefined
            ? undefined
            : quests.quests.find((candidate) => candidate.id === quest.after);
    const completedAt = previous ? progressOf(quests, colony, previous, at).completedAt : null;
    const waiting = previous !== undefined && (completedAt === null || completedAt > at);

    return { locked: unmet.length > 0 || waiting, unmet };
}

/** Scores each matching count step in the period containing the fact. */
export function recordQuestFact(quests: QuestPack, colony: Colony, fact: Fact): Colony {
    let current = colony;
    for (const quest of quests.quests) {
        const scored = quest.steps.flatMap((step, index) => {
            const points = "count" in step ? pointsForFact(step.count, fact) : 0;
            return points > 0 ? [{ index, points }] : [];
        });
        if (scored.length === 0 || questGate(quests, colony, quest, fact.occurredAt).locked) {
            continue;
        }

        const progress = progressOf(quests, current, quest, fact.occurredAt);
        const points = { ...progress.points };
        for (const score of scored) {
            points[score.index] = (points[score.index] ?? 0) + score.points;
        }
        current = withQuestProgress(current, { ...progress, points });
    }
    return current;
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
