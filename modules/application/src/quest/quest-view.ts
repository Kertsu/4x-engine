import type { Amounts, QuestStatus } from "@4x-engine/core";

export type QuestView = Omit<QuestStatus, "periodStart" | "resetsAt"> & {
    periodStart: string | null;
    resetsAt: string | null;
};

export type QuestClaimView = {
    resources: Amounts;
    items: Record<string, number>;
    quest: QuestView;
};

export function toQuestView(status: QuestStatus): QuestView {
    return {
        ...status,
        periodStart: status.periodStart?.toISOString() ?? null,
        resetsAt: status.resetsAt?.toISOString() ?? null,
    };
}
