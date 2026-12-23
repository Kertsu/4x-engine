import { AllianceErrors } from "../alliance/alliance-errors.js";
import { rankIndex, requirePermission, type Alliance } from "../alliance/alliance.js";
import type { ContentPack } from "../content/content-pack.js";
import type { Report } from "../report/report.js";
import { addSeconds } from "../shared/time.js";
import { AllianceInviteErrors } from "./alliance-invite-errors.js";

/**
 * A place in an alliance offered to a base that is in none, whatever the alliance's join policy.
 * It is the alliance's: it stays when the member who sent it leaves. It goes when the base accepts
 * or declines it, joins or founds any alliance, and when the alliance revokes it or disbands. From
 * `expiresAt` on it counts for nothing.
 */
export type AllianceInvite = {
    allianceId: string;
    baseId: string;
    /** The member who sent it. */
    byBaseId: string;
    /** The rank the base joins at, fixed when it is sent; null when the pack has no ranks. */
    rankId: string | null;
    invitedAt: Date;
    expiresAt: Date;
};

/** Where a page of invites ended: `id` is the alliance's in a base's list, or the base's. */
export type AllianceInviteCursor = { invitedAt: Date; id: string };

/**
 * The invite `byBaseId` sends at `now`, for the pack's `allianceInviteSeconds`. Without a `rankId`
 * the base joins at the lowest rank, as after an approval. The leader may name any rank, and a
 * member whose rank has `invite` those below its own.
 *
 * Throws `NOT_PERMITTED` without that permission or for a rank that isn't below its own, and
 * `UNKNOWN_RANK` for a rank the pack doesn't list.
 */
export function createInvite(
    pack: ContentPack,
    alliance: Alliance,
    { byBaseId, baseId, rankId }: { byBaseId: string; baseId: string; rankId?: string },
    now: Date
): AllianceInvite {
    requirePermission(pack, alliance, byBaseId, "invite");
    const ranks = pack.base.allianceRanks;
    if (rankId !== undefined) {
        const index = ranks.findIndex((rank) => rank.id === rankId);
        if (index === -1) {
            throw AllianceErrors.UNKNOWN_RANK();
        }
        const inviter = alliance.members.find((member) => member.baseId === byBaseId)!;
        if (index >= rankIndex(pack, alliance, inviter)) {
            throw AllianceErrors.NOT_PERMITTED("can only invite to a lower rank");
        }
    }

    return {
        allianceId: alliance.id,
        baseId,
        byBaseId,
        rankId: rankId ?? ranks[0]?.id ?? null,
        invitedAt: now,
        expiresAt: addSeconds(now, pack.base.allianceInviteSeconds),
    };
}

/** Whether the invite, null for none, can be accepted, declined and revoked at `now`. */
export function isPending(invite: AllianceInvite | null, now: Date): invite is AllianceInvite {
    return invite !== null && now < invite.expiresAt;
}

/** Throws `UNKNOWN_INVITE` unless the invite is pending at `now`. */
export function requirePending(
    invite: AllianceInvite | null,
    now: Date
): asserts invite is AllianceInvite {
    if (!isPending(invite, now)) {
        throw AllianceInviteErrors.UNKNOWN_INVITE("no such invite, or it has expired");
    }
}

/**
 * Throws `INVITE_LIMIT_REACHED` when the alliance has the pack's `allianceInviteLimit` pending
 * invites besides the one it is about to send, which may replace one of the same base.
 */
export function requireInviteRoom(pack: ContentPack, otherInvites: number): void {
    const limit = pack.base.allianceInviteLimit;
    if (otherInvites >= limit) {
        throw AllianceInviteErrors.INVITE_LIMIT_REACHED(`at most ${limit} pending invites`);
    }
}

/**
 * Tells a base that an alliance invited it, and on what terms. It takes the place of the one about
 * the alliance's invite before (see ReportRepository.replace), so an inbox has one per alliance.
 */
export function invitedReport(reportId: string, invite: AllianceInvite): Report {
    const { allianceId, byBaseId, rankId, invitedAt, expiresAt } = invite;

    return {
        id: reportId,
        type: "alliance.invited",
        at: invitedAt,
        payload: { allianceId, byBaseId, rankId, expiresAt: expiresAt.toISOString() },
        read: false,
    };
}
