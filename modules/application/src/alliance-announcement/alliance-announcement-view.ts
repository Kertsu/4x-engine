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

/** A cursor as the routes write it, `<postedAt>/<id>`: `next`, `?after=` and the live feed's. */
export function toAllianceAnnouncementCursor({ postedAt, id }: AllianceAnnouncementCursor): string {
    return `${postedAt.toISOString()}/${id}`;
}
