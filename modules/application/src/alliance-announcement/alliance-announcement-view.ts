import type { AllianceAnnouncement, AllianceAnnouncementCursor } from "@4x-engine/core";

export type AllianceAnnouncementView = Omit<AllianceAnnouncement, "postedAt"> & {
    postedAt: string;
};

export type AllianceAnnouncementsPage = {
    announcements: Array<AllianceAnnouncementView>;
    next: AllianceAnnouncementCursor | null;
};

export function toAllianceAnnouncementView(
    announcement: AllianceAnnouncement
): AllianceAnnouncementView {
    return { ...announcement, postedAt: announcement.postedAt.toISOString() };
}
