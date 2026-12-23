import type { AllianceInvite } from "@4x-engine/core";

/** `rankId` is the rank the base joins at; null when the pack has no ranks. */
export type AllianceInviteView = Omit<AllianceInvite, "invitedAt" | "expiresAt"> & {
    invitedAt: string;
    expiresAt: string;
};

/** Invites, newest first. `next` is the cursor of the page after this one, null at the end. */
export type AllianceInvitesView = { invites: Array<AllianceInviteView>; next: string | null };

export function toAllianceInviteView(invite: AllianceInvite): AllianceInviteView {
    return {
        ...invite,
        invitedAt: invite.invitedAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
    };
}

/**
 * A page of `limit` invites, from `invites` with one more when there is another page. `idOf` tells
 * apart those of one moment.
 */
export function toAllianceInvitesView(
    invites: ReadonlyArray<AllianceInvite>,
    limit: number,
    idOf: (invite: AllianceInvite) => string
): AllianceInvitesView {
    const last = invites[limit - 1];

    return {
        invites: invites.slice(0, limit).map(toAllianceInviteView),
        next: invites.length > limit ? `${last.invitedAt.toISOString()}/${idOf(last)}` : null,
    };
}
