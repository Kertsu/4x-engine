import {
    allianceSearch,
    requireCursorOf,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedBase } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import {
    toAllianceBrowserEntryView,
    type AllianceBrowserPage,
    type AllianceBrowserPageCursor,
} from "./alliance-browser-view.js";

const ALLIANCE_BROWSER_PAGE_SIZE = 20;

/** Lists the alliances a base could join. Reads only, and takes no locks. */
export class AllianceBrowserService {
    constructor(
        private readonly pack: ContentPack,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * A page of the alliances of the base's home world, or of those whose name or tag holds
     * `query`.
     *
     * Throws `NOT_FOUND` for an unowned base, and `INVALID_QUERY` for a query that is too long or
     * holds a NUL, or a cursor from another search.
     */
    listAlliances(
        accountId: string,
        baseId: string,
        { query, after }: { query?: string; after?: AllianceBrowserPageCursor }
    ): Promise<AllianceBrowserPage> {
        return this.unitOfWork.run(async ({ allianceBrowser, bases }) => {
            const { homeWorldId } = requireOwnedBase(await bases.findIdentity(baseId), accountId);
            const search = allianceSearch(query);
            if (after) {
                requireCursorOf(search, after.search);
            }

            const allianceSize = this.pack.base.allianceSize ?? null;
            const listings = await allianceBrowser.list({
                worldId: homeWorldId,
                search,
                allianceSize,
                after,
                limit: ALLIANCE_BROWSER_PAGE_SIZE + 1,
            });
            const page = listings.slice(0, ALLIANCE_BROWSER_PAGE_SIZE);
            const leaders = new Map(
                (await bases.profilesByIds(page.map(({ leaderBaseId }) => leaderBaseId))).map(
                    (base) => [base.id, base]
                )
            );

            const last = page.at(-1);
            return {
                alliances: page.map((listing) => {
                    const leader = leaders.get(listing.leaderBaseId);
                    if (!leader) {
                        throw new Error(`Missing leader base of alliance ${listing.id}`);
                    }
                    return toAllianceBrowserEntryView(
                        listing,
                        allianceSize,
                        toProfileView(this.pack, leader, listing.tag)
                    );
                }),
                next:
                    last && listings.length > page.length
                        ? {
                              ...last,
                              // Pages that began without power in their order go on without it.
                              power: after?.power === null ? null : last.power,
                              search,
                          }
                        : null,
            };
        });
    }
}
