import type { AccountBan } from "@4x-engine/core";

/** A ban as an operator sees it, with the note and who gave it. Never sent to the player. */
export type AccountBanView = {
    id: string;
    from: string;
    until: string | null;
    reasonCode: string;
    note: string | null;
    actor: string;
    liftedAt: string | null;
};

export function toAccountBanView(ban: AccountBan): AccountBanView {
    return {
        id: ban.id,
        from: ban.from.toISOString(),
        until: ban.until?.toISOString() ?? null,
        reasonCode: ban.reasonCode,
        note: ban.note,
        actor: ban.actor,
        liftedAt: ban.liftedAt?.toISOString() ?? null,
    };
}
