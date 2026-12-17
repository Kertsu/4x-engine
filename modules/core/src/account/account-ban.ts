/**
 * One ban of an account, as an operator gave it: kept after it ends, as the account's history.
 * The account is banned while one of its bans is active (`isBanActive`): nothing ends a ban but
 * the time passing or an operator lifting it, and nothing needs to run when it ends.
 */
export type AccountBan = {
    id: string;
    accountId: string;
    /** When it was given. */
    from: Date;
    /** When it ends by itself; null for a permanent ban. */
    until: Date | null;
    /** Why, as a code the client may show the player a text for. */
    reasonCode: string;
    /** What the operator noted for other operators. Never reaches the player. */
    note: string | null;
    /** Who gave it: the operator's name, as the admin call said (`X-Admin-Actor`). */
    actor: string;
    /** When an operator lifted it, or a ban that replaced it started; null otherwise. */
    liftedAt: Date | null;
};

/**
 * Whether the ban keeps its account out at `now`: not lifted, and not run out. A ban starts when
 * it commits, by every server's clock, so a server whose clock is behind the one that gave it
 * doesn't let the account in meanwhile: `from` is only its history.
 */
export function isBanActive(ban: AccountBan, now: Date): boolean {
    return ban.liftedAt === null && (ban.until === null || now < ban.until);
}

/** When a ban lifted at `now` ends: never before it started, whatever the clock says. */
export function liftedAt(ban: AccountBan, now: Date): Date {
    return now > ban.from ? now : ban.from;
}

/**
 * Whether a new ban says the same as the active one, as when the same admin call is sent twice:
 * then it changes nothing.
 */
export function isSameBan(
    active: AccountBan,
    { until, reasonCode, note }: Pick<AccountBan, "until" | "reasonCode" | "note">
): boolean {
    return (
        (active.until?.getTime() ?? null) === (until?.getTime() ?? null) &&
        active.reasonCode === reasonCode &&
        active.note === note
    );
}
