import type { Amounts } from "@4x-engine/core";

/** A drop table as players may see it: each entry's reward and its chance per roll, in percent. */
export type DropView = {
    drop: string;
    entries: Array<{
        entryId: string;
        reward: { resources: Amounts; items: Amounts };
        chance: number;
    }>;
};
