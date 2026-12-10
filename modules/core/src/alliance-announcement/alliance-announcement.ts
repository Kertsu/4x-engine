import { AllianceErrors } from "../alliance/alliance-errors.js";
import { requirePermission, type Alliance } from "../alliance/alliance.js";
import type { ContentPack } from "../content/content-pack.js";
import { addSeconds } from "../shared/time.js";
import { AllianceAnnouncementErrors } from "./alliance-announcement-errors.js";

export const KEPT_ALLIANCE_ANNOUNCEMENTS = 50;
const MAX_ANNOUNCEMENT_LENGTH = 500;
const ANNOUNCEMENT_INTERVAL_SECONDS = 60;

export type AllianceAnnouncement = {
    id: string;
    allianceId: string;
    authorColonyId: string;
    text: string;
    postedAt: Date;
};

export type AllianceAnnouncementCursor = Pick<AllianceAnnouncement, "postedAt" | "id">;

/** Throws `NOT_IN_ALLIANCE` for a nonmember, or `NOT_PERMITTED` without posting permission. */
export function requireAnnouncementPosting(
    pack: ContentPack,
    alliance: Alliance | null,
    colonyId: string
): asserts alliance is Alliance {
    if (!alliance?.members.some((member) => member.colonyId === colonyId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    requirePermission(pack, alliance, colonyId, "postAnnouncements");
}

/**
 * Throws `INVALID_ANNOUNCEMENT_TEXT` for blank text or a NUL, `ANNOUNCEMENT_TOO_LONG` above 500
 * characters after trimming, and `ANNOUNCEMENT_RATE_LIMITED` within a minute of the latest post.
 */
export function createAllianceAnnouncement(
    draft: Omit<AllianceAnnouncement, "postedAt">,
    now: Date,
    latestPostedAt: Date | null
): AllianceAnnouncement {
    const text = draft.text.trim();
    if (text.length === 0) {
        throw AllianceAnnouncementErrors.INVALID_ANNOUNCEMENT_TEXT();
    }
    let length = 0;
    for (const character of text) {
        if (character === "\0") {
            throw AllianceAnnouncementErrors.INVALID_ANNOUNCEMENT_TEXT();
        }
        length += 1;
        if (length > MAX_ANNOUNCEMENT_LENGTH) {
            throw AllianceAnnouncementErrors.ANNOUNCEMENT_TOO_LONG(
                `at most ${MAX_ANNOUNCEMENT_LENGTH} characters`
            );
        }
    }

    const nextPostAt = latestPostedAt && addSeconds(latestPostedAt, ANNOUNCEMENT_INTERVAL_SECONDS);
    if (nextPostAt && now < nextPostAt) {
        throw AllianceAnnouncementErrors.ANNOUNCEMENT_RATE_LIMITED(
            `until ${nextPostAt.toISOString()}`
        );
    }

    return { ...draft, text, postedAt: now };
}
