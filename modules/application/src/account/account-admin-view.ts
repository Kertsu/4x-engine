import type { Account, Session, SessionRevokeReason } from "@4x-engine/core";

import type { IdentityView } from "../identity/identity-view.js";
import type { AccountBanView } from "./account-ban-view.js";

/** A session as an operator sees it: when and where, never a token or its hash. */
export type AdminSessionView = {
    id: string;
    deviceLabel: string | null;
    createdAt: string;
    lastRefreshedAt: string;
    revokedAt: string | null;
    revokeReason: SessionRevokeReason | null;
};

/** A deletion as an operator sees it: who asked for it, and whether it was carried out. */
export type AdminDeletionView = {
    requestedAt: string;
    deletesAt: string;
    /** The operator who asked for it, or null when the player did. */
    actor: string | null;
    deletedAt: string | null;
};

/**
 * An account as an operator looks it up: its bases with their worlds, how it signs in, its
 * newest sessions, its active ban and every ban it had, and how many of its purchases were
 * refunded. Nothing in it signs anybody in: identities show only their provider.
 */
export type AdminAccountView = {
    id: string;
    createdAt: string;
    refundCount: number;
    /** Its deletion, waiting or carried out, or null when none was asked for. */
    deletion: AdminDeletionView | null;
    ban: AccountBanView | null;
    bases: Array<{ id: string; name: string; world: { id: string; number: number; name: string } }>;
    identities: Array<IdentityView>;
    sessions: Array<AdminSessionView>;
    bans: Array<AccountBanView>;
};

export function toAdminSessionView(session: Session): AdminSessionView {
    return {
        id: session.id,
        deviceLabel: session.deviceLabel,
        createdAt: session.createdAt.toISOString(),
        lastRefreshedAt: session.lastRefreshedAt.toISOString(),
        revokedAt: session.revokedAt?.toISOString() ?? null,
        revokeReason: session.revokeReason,
    };
}

/** The account's deletion as an operator sees it; null when none was asked for. */
export function toDeletionView({
    deletion,
    deletedAt,
}: Pick<Account, "deletion" | "deletedAt">): AdminDeletionView | null {
    return (
        deletion && {
            requestedAt: deletion.requestedAt.toISOString(),
            deletesAt: deletion.deletesAt.toISOString(),
            actor: deletion.actor,
            deletedAt: deletedAt?.toISOString() ?? null,
        }
    );
}
