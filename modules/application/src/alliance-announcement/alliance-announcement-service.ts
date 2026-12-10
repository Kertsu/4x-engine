import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    createAllianceAnnouncement,
    KEPT_ALLIANCE_ANNOUNCEMENTS,
    requireAnnouncementPosting,
    type AllianceAnnouncementCursor,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony } from "../colony/colony-settlement.js";
import {
    toAllianceAnnouncementView,
    type AllianceAnnouncementsPage,
    type AllianceAnnouncementView,
} from "./alliance-announcement-view.js";

const ANNOUNCEMENT_PAGE_SIZE = 20;

export class AllianceAnnouncementService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /** Throws `NOT_FOUND` for an unowned colony, or `NOT_IN_ALLIANCE` for a nonmember. */
    listAnnouncements(
        accountId: string,
        colonyId: string,
        after?: AllianceAnnouncementCursor
    ): Promise<AllianceAnnouncementsPage> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const announcements = await repositories.allianceAnnouncements.listForMember(colonyId, {
                after,
                limit: ANNOUNCEMENT_PAGE_SIZE + 1,
            });
            if (!announcements) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }

            const last = announcements[ANNOUNCEMENT_PAGE_SIZE - 1];
            return {
                announcements: announcements
                    .slice(0, ANNOUNCEMENT_PAGE_SIZE)
                    .map(toAllianceAnnouncementView),
                next:
                    announcements.length > ANNOUNCEMENT_PAGE_SIZE
                        ? { postedAt: last.postedAt, id: last.id }
                        : null,
            };
        });
    }

    /**
     * Locks the alliance through authorization, rate checking, insert and trim.
     * Throws `NOT_FOUND` for an unowned colony, `NOT_IN_ALLIANCE` for a nonmember,
     * `NOT_PERMITTED` without posting permission, `INVALID_ANNOUNCEMENT_TEXT` for blank text
     * or a NUL, `ANNOUNCEMENT_TOO_LONG` above 500 characters, or `ANNOUNCEMENT_RATE_LIMITED`
     * within a minute of the alliance's latest post.
     */
    postAnnouncement(
        accountId: string,
        colonyId: string,
        text: string
    ): Promise<AllianceAnnouncementView> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedColony(await repositories.colonies.findById(colonyId), accountId);
            const allianceId = await repositories.alliances.allianceOf(colonyId);
            const alliance = allianceId
                ? await repositories.alliances.findByIdForUpdate(allianceId)
                : null;
            requireAnnouncementPosting(this.pack, alliance, colonyId);

            const announcements = repositories.allianceAnnouncements;
            const latestPostedAt = await announcements.findLatestPostedAt(alliance.id);
            const announcement = createAllianceAnnouncement(
                { id: randomUUID(), allianceId: alliance.id, authorColonyId: colonyId, text },
                this.clock.now(),
                latestPostedAt
            );

            await announcements.insert(announcement);
            await announcements.keepLatest(alliance.id, KEPT_ALLIANCE_ANNOUNCEMENTS);

            return toAllianceAnnouncementView(announcement);
        });
    }
}
