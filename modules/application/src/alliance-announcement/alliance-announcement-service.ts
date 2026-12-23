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

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase } from "../base/base-settlement.js";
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
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** Throws `NOT_FOUND` for an unowned base, or `NOT_IN_ALLIANCE` for a nonmember. */
    listAnnouncements(
        accountId: string,
        baseId: string,
        after?: AllianceAnnouncementCursor
    ): Promise<AllianceAnnouncementsPage> {
        return this.unitOfWork.run(async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const announcements = await repositories.allianceAnnouncements.listForMember(baseId, {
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
     * Throws `NOT_FOUND` for an unowned base, `NOT_IN_ALLIANCE` for a nonmember,
     * `NOT_PERMITTED` without posting permission, `INVALID_ANNOUNCEMENT_TEXT` for blank text
     * or a NUL, `ANNOUNCEMENT_TOO_LONG` above 500 characters, or `ANNOUNCEMENT_RATE_LIMITED`
     * within a minute of the alliance's latest post.
     */
    postAnnouncement(
        accountId: string,
        baseId: string,
        text: string
    ): Promise<AllianceAnnouncementView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const allianceId = await repositories.alliances.allianceOf(baseId);
            const alliance = allianceId
                ? await repositories.alliances.findByIdForUpdate(allianceId)
                : null;
            requireAnnouncementPosting(this.pack, alliance, baseId);

            const announcements = repositories.allianceAnnouncements;
            const latestPostedAt = await announcements.findLatestPostedAt(alliance.id);
            const announcement = createAllianceAnnouncement(
                { id: randomUUID(), allianceId: alliance.id, authorBaseId: baseId, text },
                this.clock.now(),
                latestPostedAt
            );

            await announcements.insert(announcement);
            await announcements.keepLatest(alliance.id, KEPT_ALLIANCE_ANNOUNCEMENTS);
            repositories.domainEvents.publish("alliance.announcement-posted", {
                allianceId: alliance.id,
                announcementId: announcement.id,
            });

            return toAllianceAnnouncementView(announcement);
        });
    }
}
