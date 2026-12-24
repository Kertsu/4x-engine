import type {
    NotificationChange,
    NotificationSchedule,
    NotificationTrigger,
    Repositories,
} from "@4x-engine/core";

import type { DomainEventBus, ListenerContext } from "../domain-event/domain-event-bus.js";
import type { DomainEvent, DomainEventType } from "../domain-event/domain-events.js";
import { allianceInviteSources } from "./alliance-invite-sources.js";
import { allianceJoinedSources } from "./alliance-joined-sources.js";
import { allianceRequestSources } from "./alliance-request-sources.js";
import { attackIncomingSources } from "./attack-incoming-sources.js";
import { jobDoneSource } from "./job-done-source.js";
import type { NotificationOutbox } from "./notification-outbox.js";
import { rallyIncomingSources } from "./rally-incoming-sources.js";
import { scoutIncomingSource } from "./scout-incoming-source.js";
import { transferReceivedSource } from "./transfer-received-source.js";

/** What a source asks for: a push of the trigger it is a source of, or the end of a key's. */
export type SourceChange =
    | { schedule: Omit<NotificationSchedule, "trigger"> }
    | Extract<NotificationChange, { cancel: string }>;

/**
 * What one event asks of the pushes of one trigger. It reads what it needs, and writes nothing
 * itself. When it throws, it asks for no push and the action goes on, unless one of its reads
 * failed. A failed query fails the action, since Postgres has given up on the transaction; and a
 * base with an overdue arrival (`CatchUpNeeded`) makes the action run again once that is processed.
 * So a source never catches the error of a read.
 */
export type NotificationSource<Type extends DomainEventType> = (
    event: DomainEvent<Type>,
    repositories: Repositories
) => ReadonlyArray<SourceChange> | Promise<ReadonlyArray<SourceChange>>;

/** The events that change the pushes of one trigger, each with what it asks for. */
export type TriggerSources = { [Type in DomainEventType]?: NotificationSource<Type> };

/**
 * The sources of each trigger. Those of a trigger that is off are never asked, so it costs an
 * action nothing; an event may have a source under several triggers.
 */
export type NotificationSources = { [Trigger in NotificationTrigger]?: TriggerSources };

/** What the events of one try ask of the outbox. */
type PendingChanges = { changes: Array<NotificationChange>; deletedBaseIds: Array<string> };

/** Reports a source that threw, with the type of its event. A lost push changes no game. */
export type NotificationSourceFailure = (error: unknown, type: DomainEventType) => void;

/** The engine's triggers. The others come one by one (#132). */
export const NOTIFICATION_SOURCES: NotificationSources = {
    "attack.incoming": attackIncomingSources,
    "scout.incoming": { "scout.landed": scoutIncomingSource },
    "rally.incoming": rallyIncomingSources,
    "job.done": { "job.scheduled": jobDoneSource },
    "transfer.received": { "transfer.landed": transferReceivedSource },
    "alliance.invite": allianceInviteSources,
    "alliance.request": allianceRequestSources,
    "alliance.joined": allianceJoinedSources,
};

type NotificationListenerOptions = {
    /** Those this server writes pushes of: the ones its pack enables, none without an adapter. */
    triggers: ReadonlyArray<NotificationTrigger>;
    sources?: NotificationSources;
    onSourceFailure?: NotificationSourceFailure;
};

/**
 * Listens to the events that the sources of `triggers` name, and writes what they ask for into the
 * outbox, in the action's transaction. What all the events of one action ask for is written at
 * once, before the commit, so the rows of the outbox are locked in one order (see
 * NotificationOutbox.apply); with it go the pushes about the bases of an account that is deleted,
 * whatever the triggers. A source that throws is reported to `onSourceFailure`, and only what it
 * asks for that event is lost.
 */
export function listenForNotifications(
    domainEvents: DomainEventBus,
    outbox: NotificationOutbox,
    {
        triggers,
        sources = NOTIFICATION_SOURCES,
        onSourceFailure = () => {},
    }: NotificationListenerOptions
): void {
    const pending = new WeakMap<Repositories, PendingChanges>();
    /** What the try's events ask for so far, which is applied once all of them were heard. */
    const pendingOf = ({ repositories, beforeCommit }: ListenerContext): PendingChanges => {
        const known = pending.get(repositories);
        if (known) {
            return known;
        }

        const started: PendingChanges = { changes: [], deletedBaseIds: [] };
        pending.set(repositories, started);
        beforeCommit(async () => {
            pending.delete(repositories);
            await outbox.apply(repositories, started.changes, started.deletedBaseIds);
        });
        return started;
    };

    domainEvents.listen("account.deleted", ({ payload }, context) => {
        pendingOf(context).deletedBaseIds.push(...payload.baseIds);
    });

    for (const trigger of triggers) {
        const ofTrigger = sources[trigger] ?? {};
        const listen = <Type extends DomainEventType>(
            type: Type,
            source: NotificationSource<Type> | undefined
        ) => {
            if (!source) {
                return;
            }
            domainEvents.listen(type, async (event, context) => {
                const watched = watchingQueries(context.repositories);
                let changes: ReadonlyArray<SourceChange>;
                try {
                    changes = await source(event, watched.repositories);
                } catch (error) {
                    if (watched.failed()) {
                        throw error;
                    }
                    onSourceFailure(error, type);
                    return;
                }
                // One by one: a disband can end more pushes than a call may have arguments.
                for (const change of changes) {
                    pendingOf(context).changes.push(
                        "schedule" in change
                            ? { schedule: { ...change.schedule, trigger } }
                            : change
                    );
                }
            });
        };

        // Every event, so that a new one fails to compile until it is listed here.
        const everyEvent: { [Type in DomainEventType]: () => void } = {
            "base.founded": () => listen("base.founded", ofTrigger["base.founded"]),
            "march.dispatched": () => listen("march.dispatched", ofTrigger["march.dispatched"]),
            "march.recalled": () => listen("march.recalled", ofTrigger["march.recalled"]),
            "scout.landed": () => listen("scout.landed", ofTrigger["scout.landed"]),
            "transfer.landed": () => listen("transfer.landed", ofTrigger["transfer.landed"]),
            "rally.recalled": () => listen("rally.recalled", ofTrigger["rally.recalled"]),
            "job.scheduled": () => listen("job.scheduled", ofTrigger["job.scheduled"]),
            "alliance.invite-sent": () =>
                listen("alliance.invite-sent", ofTrigger["alliance.invite-sent"]),
            "alliance.invite-ended": () =>
                listen("alliance.invite-ended", ofTrigger["alliance.invite-ended"]),
            "alliance.request-sent": () =>
                listen("alliance.request-sent", ofTrigger["alliance.request-sent"]),
            "alliance.request-ended": () =>
                listen("alliance.request-ended", ofTrigger["alliance.request-ended"]),
            "alliance.requests-dropped": () =>
                listen("alliance.requests-dropped", ofTrigger["alliance.requests-dropped"]),
            "alliance.approver-lost": () =>
                listen("alliance.approver-lost", ofTrigger["alliance.approver-lost"]),
            "alliance.member-joined": () =>
                listen("alliance.member-joined", ofTrigger["alliance.member-joined"]),
            "alliance.member-left": () =>
                listen("alliance.member-left", ofTrigger["alliance.member-left"]),
            "alliance.disbanded": () =>
                listen("alliance.disbanded", ofTrigger["alliance.disbanded"]),
            "account.sessions-revoked": () =>
                listen("account.sessions-revoked", ofTrigger["account.sessions-revoked"]),
            "account.deleted": () => listen("account.deleted", ofTrigger["account.deleted"]),
            "alliance.announcement-posted": () =>
                listen("alliance.announcement-posted", ofTrigger["alliance.announcement-posted"]),
        };
        for (const listenToEvent of Object.values(everyEvent)) {
            listenToEvent();
        }
    }
}

/**
 * `repositories` as a source gets them, and whether one of their calls failed: the call of a
 * repository is a query, unless it fails before it sends one, which counts all the same.
 */
function watchingQueries(repositories: Repositories) {
    let failed = false;
    const fail = (error: unknown): never => {
        failed = true;
        throw error;
    };
    const watch = (repository: object): object =>
        new Proxy(repository, {
            get(target, key, receiver) {
                const value: unknown = Reflect.get(target, key, receiver);
                if (typeof value !== "function") {
                    return value;
                }

                return (...args: Array<unknown>): unknown => {
                    try {
                        const result: unknown = Reflect.apply(value, target, args);
                        // Drizzle's builders are thenables, not promises: each one is a query too.
                        return isThenable(result) ? Promise.resolve(result).catch(fail) : result;
                    } catch (error) {
                        return fail(error);
                    }
                };
            },
        });
    const watched = new Proxy(repositories, {
        get(target, key, receiver) {
            const repository: unknown = Reflect.get(target, key, receiver);
            return typeof repository === "object" && repository !== null
                ? watch(repository)
                : repository;
        },
    });

    return { repositories: watched, failed: () => failed };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        (typeof value === "object" || typeof value === "function") &&
        value !== null &&
        "then" in value &&
        typeof value.then === "function"
    );
}
