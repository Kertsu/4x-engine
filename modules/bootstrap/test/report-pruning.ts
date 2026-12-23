import type { ReportRepository } from "@4x-engine/core";

/** Deletes every hidden report in the caller's transaction and returns how many. */
export async function pruneHiddenReports(reports: ReportRepository): Promise<number> {
    const crowded = await reports.hiddenCounts();
    const hidden = crowded.reduce((sum, { count }) => sum + count, 0);

    return reports.pruneHidden(
        crowded.map(({ baseId }) => baseId),
        hidden
    );
}
