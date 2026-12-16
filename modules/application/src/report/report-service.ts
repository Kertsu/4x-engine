import {
    markReportsRead,
    type Clock,
    type Base,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toReportsView, type ReportsView } from "./report-view.js";

/**
 * Responsible for a base's inbox.
 *
 * Every operation throws `NOT_FOUND` for a base the account doesn't own.
 */
export class ReportService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    getReports(accountId: string, baseId: string): Promise<ReportsView> {
        return this.unitOfWork.run(async (repositories) =>
            toReportsView(await this.settleAndSave(repositories, accountId, baseId))
        );
    }

    /** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
    markReportsRead(
        accountId: string,
        baseId: string,
        ids: Array<string> | "all"
    ): Promise<ReportsView> {
        return this.unitOfWork.run(async (repositories) => {
            // Settle first, so "all" also covers reports filed by returns not yet saved.
            const base = await this.settleAndSave(repositories, accountId, baseId);
            const marked = markReportsRead(base, ids);

            await repositories.bases.update(marked);

            return toReportsView(marked);
        });
    }

    /**
     * Settles a base under its row lock and saves it if a march came home since the last save,
     * so the reports that return filed are kept. getBase stays read-only: a report it would
     * create is recreated identically (same id, same `at`) by the next settle that does save,
     * whether here or on any other write path.
     */
    private async settleAndSave(
        repositories: Repositories,
        accountId: string,
        baseId: string
    ): Promise<Base> {
        const base = requireOwnedBase(
            await repositories.bases.findByIdForUpdate(baseId),
            accountId
        );
        const settled = await settleBase(this.pack, repositories, base, this.clock.now());

        const hasNewReports = settled.reports.some(
            (report) => !base.reports.some((existing) => existing.id === report.id)
        );
        if (!hasNewReports) {
            return base;
        }

        await repositories.bases.update(settled);

        return { ...settled, version: settled.version + 1 };
    }
}
