import type { Session, SessionRevokeReason } from "@4x-engine/core";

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

/**
 * An account as an operator looks it up: its bases with their worlds, how it signs in, its
 * newest sessions, its active ban and every ban it had, and how many of its purchases were
 * refunded. Nothing in it signs anybody in: identities show only their provider.
 */
export type AdminAccountView = {
    id: string;
    createdAt: string;
    refundCount: number;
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
