import type { Base } from "../base/base.js";
import { unmetRequirements } from "../base/requirements.js";
import { clawBackRewards, type CountRewardCredit, type RewardClawback } from "../base/reward.js";
import { hasStarted } from "../content/available-from.js";
import type { ContentPack, QuestDef, QuestStep, Requirement } from "../content/content-pack.js";
import { isRetired } from "../content/retired.js";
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
    /** Set on a retired quest, which is shown only while it has a step to claim. */
    retired?: true;
};

/**
 * What the base sees of its quests at `now`, in pack order, without the quests that haven't
 * started yet (see hasStarted). The base is already settled. A retired quest is left out too,
 * unless it has a step the base reached and hasn't claimed.
 */
export function questStatuses(pack: ContentPack, base: Base, now: Date): Array<QuestStatus> {
    const at = questTime(base, now);
    return pack.quests.quests
        .filter((quest) => hasStarted(quest, at))
        .flatMap((quest) => {
            const status = questStatus(pack, base, quest, at);
            const claimable = status.steps.some((step) => step.reached && !step.claimed);
            return !status.retired || claimable ? [status] : [];
        });
}

/**
 * The time quests count at for something at `at` on a base: `at`, or the base's last settle when
 * that is later. Later happens when another server's clock is ahead and settled the base already:
 * past a reset, that settle delivered the period before it and the base no longer holds its
 * progress, so a server that is behind counts, shows and claims in the later period too, and never
 * pays the period that ended again. The same time decides whether a quest has started,
 * even in an unchanged period.
 */
export function questTime(base: Pick<Base, "resourcesAt">, at: Date): Date {
    return base.resourcesAt > at ? base.resourcesAt : at;
}

export function questStatus(pack: ContentPack, base: Base, quest: QuestDef, at: Date): QuestStatus {
    const progress = progressOf(pack, base, quest, at);
    const { locked, unmet } = questGate(base, quest, at);

    return {
        questId: quest.id,
        reset: quest.reset,
        periodStart: progress.periodEnd === null ? null : progress.periodStart,
        resetsAt: progress.periodEnd,
        after: quest.after,
        ...(isRetired(quest) && { retired: true as const }),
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
                reached: !locked && reachCounts(quest) && unmetReach.length === 0,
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

/**
 * Scores each matching count step of a quest the fact's time unlocks, in the period the fact
 * counts in (see questTime). A quest counts only facts that occurred from its `availableFrom` on,
 * also when they land later, such as a march that arrived just before and is settled after it. A
 * retired quest counts only facts that occurred before it was retired, by the same rule.
 */
export function recordQuestFact(pack: ContentPack, base: Base, fact: Fact) {
    const at = questTime(base, fact.occurredAt);
    let current = base;
    const contributions: Array<QuestContribution> = [];
    for (const quest of pack.quests.quests.filter((candidate) => countsAt(candidate, fact))) {
        const scored = quest.steps.flatMap((step, index) => {
            const points = "count" in step ? pointsForFact(step.count, fact) : 0;
            return points > 0 ? [{ index, points }] : [];
        });
        if (
            scored.length === 0 ||
            !hasStarted(quest, fact.occurredAt) ||
            questGate(base, quest, fact.occurredAt).locked
        ) {
            continue;
        }

        const progress = progressOf(pack, current, quest, at);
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
    now: Date
): RewardClawback {
    const at = questTime(base, now);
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
    pack: ContentPack,
    base: Base,
    quest: QuestDef,
    at: Date
): QuestProgress {
    const period = questPeriod(quest.reset, pack.time, at);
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

/**
 * Whether a quest counts `fact`: a retired one only when the fact occurred before its `retiredAt`,
 * and never without one.
 */
function countsAt(quest: QuestDef, fact: Pick<Fact, "occurredAt">): boolean {
    return (
        !isRetired(quest) || (quest.retiredAt !== undefined && fact.occurredAt < quest.retiredAt)
    );
}

/**
 * Whether a reach step of the quest can count as reached. Reaching isn't stored, so a retired
 * quest's step is judged by the base's levels now: a quest that never resets pays it at most once,
 * also to a base that reaches it after the retirement, but one that resets would pay it again in
 * every period, so its reach steps no longer count. Nor do those of a quest that hadn't started
 * when it was retired: its `availableFrom` must come before its `retiredAt`, as for a fact, so
 * one that starts at the very instant it is retired never counted anything.
 */
function reachCounts(quest: QuestDef): boolean {
    if (!isRetired(quest)) {
        return true;
    }
    const { retiredAt, availableFrom } = quest;
    return (
        quest.reset === "none" &&
        retiredAt !== undefined &&
        (availableFrom === undefined || availableFrom < retiredAt)
    );
}
