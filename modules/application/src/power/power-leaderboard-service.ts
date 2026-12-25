import type { ContentPack, PowerPlace, UnitOfWork } from "@4x-engine/core";

import { requireOwnedBase } from "../base/base-settlement.js";
import { LEADERBOARD_READ_LIMIT, toLeaderboardPage } from "../shared/leaderboard-page.js";
import {
    toAlliancePowerEntryView,
    toBasePowerEntryView,
    type AlliancePowerEntryView,
    type BasePowerEntryView,
    type PowerLeaderboardView,
} from "./power-leaderboard-view.js";

/** Ranks a world by power, as it is stored: reads only, takes no locks and settles nothing. */
export class PowerLeaderboardService {
    constructor(
        private readonly pack: ContentPack,
        private readonly heavyReads: UnitOfWork
    ) {}

    /**
     * A page of the bases of the base's home world, with the base's own entry as `me`.
     *
     * Throws `NOT_FOUND` for an unowned base.
     */
    rankBases(
        accountId: string,
        baseId: string,
        after?: PowerPlace
    ): Promise<PowerLeaderboardView<BasePowerEntryView>> {
        return this.heavyReads.run(async ({ bases, powerLeaderboard }) => {
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const { entries, own } = await powerLeaderboard.bases({
                worldId: base.homeWorldId,
                after,
                limit: LEADERBOARD_READ_LIMIT,
                ownId: base.id,
            });
            const { page, next } = toLeaderboardPage(entries);

            return {
                entries: page.map((entry) => toBasePowerEntryView(this.pack, entry)),
                next,
                me: own && toBasePowerEntryView(this.pack, own),
            };
        });
    }

    /**
     * A page of the alliances of the base's home world, with the entry of the base's alliance as
     * `me`, or null when it is in none.
     *
     * Throws `NOT_FOUND` for an unowned base.
     */
    rankAlliances(
        accountId: string,
        baseId: string,
        after?: PowerPlace
    ): Promise<PowerLeaderboardView<AlliancePowerEntryView>> {
        return this.heavyReads.run(async ({ alliances, bases, powerLeaderboard }) => {
            const base = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const { entries, own } = await powerLeaderboard.alliances({
                worldId: base.homeWorldId,
                after,
                limit: LEADERBOARD_READ_LIMIT,
                ownId: await alliances.allianceOf(base.id),
            });
            const { page, next } = toLeaderboardPage(entries);

            return {
                entries: page.map(toAlliancePowerEntryView),
                next,
                me: own && toAlliancePowerEntryView(own),
            };
        });
    }
}
