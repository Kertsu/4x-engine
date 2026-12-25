/**
 * What an operator can change, by the stable name its record keeps, with the kind of thing it
 * changes. The records stay for good, so a name is never changed or used for something else.
 */
export const ADMIN_ACTIONS = {
    "account.ban": "account",
    "account.lift": "account",
    "account.deletion.schedule": "account",
    "arrival.cancel": "arrival",
    "event.schedule.choose": "event-schedule",
    "event.schedule.create": "event-schedule",
    "event.schedule.delete": "event-schedule",
    "event.schedule.stop": "event-schedule",
    "event.window.create": "event-window",
    "event.window.delete": "event-window",
    "match.create": "match",
    "season.close": "season",
    "season.create": "season",
    "world.open": "world",
} as const;

export type AdminAction = keyof typeof ADMIN_ACTIONS;

export type AdminTargetType = (typeof ADMIN_ACTIONS)[AdminAction];

/** A value that comes back from JSON as it went in, so times are ISO text. */
export type AdminAuditValue =
    | string
    | number
    | boolean
    | null
    | undefined
    | ReadonlyArray<AdminAuditValue>
    | { readonly [name: string]: AdminAuditValue };

/**
 * One change an operator made, saved in the transaction that made it and kept for good (see
 * docs/getting-started.md#admin-audit-log).
 */
export type AdminAuditEntry = {
    id: string;
    at: Date;
    /** The operator's name, as the admin call said (`X-Admin-Actor`). */
    actor: string;
    action: AdminAction;
    targetType: AdminTargetType;
    targetId: string;
    /**
     * What was asked for, and what it changed as `before` and `after`. Never a text that the
     * deletion of an account erases or that may name a player, such as a base's name or a ban's
     * note: only the id of what holds it.
     */
    details: { readonly [name: string]: AdminAuditValue };
};
