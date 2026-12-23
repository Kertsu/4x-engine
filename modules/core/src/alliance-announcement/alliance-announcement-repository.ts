import type { AllianceAnnouncement, AllianceAnnouncementCursor } from "./alliance-announcement.js";

export type AllianceAnnouncementQuery = { limit: number; after?: AllianceAnnouncementCursor };

export type AllianceAnnouncementRepository = {
    /** Newest first, from current membership in the same read. Null for a nonmember. */
    listForMember(
        baseId: string,
        query: AllianceAnnouncementQuery
    ): Promise<Array<AllianceAnnouncement> | null>;
    findLatestPostedAt(allianceId: string): Promise<Date | null>;
    /** The newest announcement's cursor; null when the alliance has none. */
    findLatestCursor(allianceId: string): Promise<AllianceAnnouncementCursor | null>;
    findById(id: string): Promise<AllianceAnnouncement | null>;
    insert(announcement: AllianceAnnouncement): Promise<void>;
    /** Drops all but the newest `keep` announcements of this alliance. */
    keepLatest(allianceId: string, keep: number): Promise<void>;
};
