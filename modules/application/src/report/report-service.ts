import {
    markReportsRead,
    type Clock,
    type Colony,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toReportsView, type ReportsView } from "./report-view.js";

/**
 * Responsible for a colony's inbox.
 *
 * Every operation throws `NOT_FOUND` for a colony the account doesn't own.
 */
export class ReportService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    getReports(accountId: string, colonyId: string): Promise<ReportsView> {
        return this.unitOfWork.run(async (repositories) =>
            toReportsView(await this.settleAndSave(repositories, accountId, colonyId))
        );
    }

    /** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
    markReportsRead(
        accountId: string,
        colonyId: string,
        ids: Array<string> | "all"
    ): Promise<ReportsView> {
        return this.unitOfWork.run(async (repositories) => {
            // Settle first, so "all" also covers reports filed by returns not yet saved.
            const colony = await this.settleAndSave(repositories, accountId, colonyId);
            const marked = markReportsRead(colony, ids);

            await repositories.colonies.update(marked);

            return toReportsView(marked);
        });
    }

    /**
     * Settles a colony under its row lock and saves it if a march came home since the last save,
     * so the reports that return filed are kept. getColony stays read-only: a report it would
     * create is recreated identically (same id, same `at`) by the next settle that does save,
     * whether here or on any other write path.
     */
    private async settleAndSave(
        repositories: Repositories,
        accountId: string,
        colonyId: string
    ): Promise<Colony> {
        const colony = requireOwnedColony(
            await repositories.colonies.findByIdForUpdate(colonyId),
            accountId
        );
        const settled = await settleColony(this.pack, repositories, colony, this.clock.now());

        const hasNewReports = settled.reports.some(
            (report) => !colony.reports.some((existing) => existing.id === report.id)
        );
        if (!hasNewReports) {
            return colony;
        }

        await repositories.colonies.update(settled);

        return { ...settled, version: settled.version + 1 };
    }
}
