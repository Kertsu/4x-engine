import type { Colony } from "../colony/colony.js";
import { creditRewards } from "../colony/reward.js";
import type { ContentPack, QuestDef } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import type { Completion } from "../settle/completion.js";
import { addMilliseconds } from "../shared/time.js";
import { questPeriod } from "./quest-period.js";
import { questStatus } from "./quest.js";

/** Resets crossed since the last settle. Each closes a period before work at its boundary. */
export function dueQuestResets(pack: ContentPack, since: Date, now: Date): Array<Completion> {
    const due: Array<Completion> = [];
    for (const reset of ["daily", "weekly"] as const) {
        const quests = pack.quests.quests.filter((quest) => quest.reset === reset);
        if (quests.length === 0) {
            continue;
        }

        let period = questPeriod(reset, pack.quests.reset, since);
        while (period.periodEnd !== null && period.periodEnd <= now) {
            const { periodStart, periodEnd: at } = period;
            due.push({
                at,
                apply: (colony) => deliverQuests(pack, colony, quests, { at, periodStart }),
            });
            period = questPeriod(reset, pack.quests.reset, at);
        }
    }
    return due;
}

function deliverQuests(
    pack: ContentPack,
    colony: Colony,
    quests: Array<QuestDef>,
    { at, periodStart }: { at: Date; periodStart: Date }
): Colony {
    const beforeReset = addMilliseconds(at, -1);
    const periodStartIso = periodStart.toISOString();
    let current = colony;
    for (const quest of quests) {
        const status = questStatus(pack.quests, current, quest, beforeReset);
        const steps = status.steps.flatMap((step, index) =>
            step.reached && !step.claimed ? [index] : []
        );
        if (steps.length === 0) {
            continue;
        }

        const credit = creditRewards(
            pack,
            current,
            steps.map((index) => quest.steps[index].reward)
        );
        current = {
            ...credit.colony,
            reports: fileReport(credit.colony.reports, {
                id: `quest:${quest.id}:${periodStartIso}`,
                type: "quest.rewarded",
                at,
                payload: {
                    questId: quest.id,
                    periodStart: periodStartIso,
                    steps,
                    reward: { resources: credit.resources, items: credit.items },
                },
            }),
        };
    }
    return current;
}
