import type { AllianceAnnouncement, AllianceAnnouncementCursor } from "@4x-engine/core";

export type AllianceAnnouncementView = Omit<AllianceAnnouncement, "postedAt"> & {
    postedAt: string;
};

export type AllianceAnnouncementsPage = {
    announcements: AllianceAnnouncementView[];
    next: AllianceAnnouncementCursor | null;
};

export function toAllianceAnnouncementView(
    announcement: AllianceAnnouncement
): AllianceAnnouncementView {
    return { ...announcement, postedAt: announcement.postedAt.toISOString() };
}
