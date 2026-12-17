import type { Clock, ContentPack, Repositories, UnitOfWork } from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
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
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    getReports(accountId: string, baseId: string): Promise<ReportsView> {
        return this.unitOfWork.run(async (repositories) => {
            await this.saveNewReports(repositories, accountId, baseId);

            return toReportsView(await repositories.reports.inbox(baseId));
        });
    }

    /** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
    markReportsRead(
        accountId: string,
        baseId: string,
        ids: Array<string> | "all"
    ): Promise<ReportsView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            // First, so "all" also covers reports filed by returns not yet saved.
            await this.saveNewReports(repositories, accountId, baseId);
            await repositories.reports.markRead(baseId, ids);

            return toReportsView(await repositories.reports.inbox(baseId));
        });
    }

    /**
     * Settles a base under its row lock and saves it if that filed a report, so the inbox has it.
     * getBase stays read-only: a report it would file is filed identically (same id, same `at`)
     * by the next settle that does save, whether here or on any other write path.
     */
    private async saveNewReports(
        repositories: Repositories,
        accountId: string,
        baseId: string
    ): Promise<void> {
        const base = requireOwnedBase(
            await repositories.bases.findByIdForUpdate(baseId),
            accountId
        );
        const settled = await settleBase(this.pack, repositories, base, this.clock.now());

        if (settled.reports.length > 0) {
            await repositories.bases.update(settled);
        }
    }
}
