import type { FailureNote, NotingUnitOfWork, Repositories, UnitOfWork } from "@4x-engine/core";

import type { DomainEvent, DomainEvents, DomainEventType } from "./domain-events.js";

/** Publishes the events of one try of one unit of work. */
export type DomainEventPublisher = {
    /** Adds the event to those its listeners get when the work has finished, before the commit. */
    publish<Type extends DomainEventType>(type: Type, payload: DomainEvents[Type]): void;
};

/** Repositories with the publisher of the same try: what work that publishes events gets. */
export type PublishingRepositories = Repositories & { domainEvents: DomainEventPublisher };

/** Work outside the database, such as a live message, that runs once the transaction committed. */
export type AfterCommit = () => Promise<void> | void;

/** Work in the transaction, once every listener of the try's events has run. */
export type BeforeCommit = () => Promise<void> | void;

/** What a listener gets besides the event. */
export type ListenerContext = {
    /** Those of the unit of work that published it: its writes commit or roll back with it. */
    repositories: Repositories;
    /** Runs `work` once the transaction has committed, and never if it doesn't. */
    afterCommit: (work: AfterCommit) => void;
    /**
     * Runs `work` in the transaction once every listener of every event of the try has run, in
     * the order asked for. For a listener that collects what several events change, and writes it
     * at once in a fixed order. It may wait for rows: the event definitions that nobody may wait
     * with are taken after it. Work that throws fails the unit of work, as a listener does.
     */
    beforeCommit: (work: BeforeCommit) => void;
};

export type DomainEventListener<Type extends DomainEventType> = (
    event: DomainEvent<Type>,
    context: ListenerContext
) => Promise<void> | void;

/** Reports after-commit work that failed, with the type of the event that asked for it. */
export type AfterCommitFailure = (error: unknown, type: DomainEventType) => void;

type PendingWork = { type: DomainEventType; work: AfterCommit };

/** What a try came to, with the work to start once it is committed. */
type Published<Result> = { result: Result; afterCommit: ReadonlyArray<PendingWork> };

/**
 * The in-process, synchronous domain-event bus. Work publishes events while it runs; once it has
 * finished, still in its transaction, each one goes to its listeners, in the order they were
 * published, and to each listener in the order it was registered. A listener that throws fails
 * the unit of work, so nothing is saved. Before-commit work that listeners asked for runs after
 * the last listener, still in the transaction.
 *
 * The events belong to one try of one unit of work: each try gets a new publisher. So a try that
 * fails, or that RetryWork runs again, leaves nothing behind, and work that runs at the same time
 * never sees another's events.
 *
 * After-commit work starts once the commit has succeeded, after the connection went back to the
 * pool, and nobody waits for it: the player has their answer meanwhile. It never runs when the
 * transaction rolled back, nor when the connection was lost during the commit, since then nobody
 * knows whether it went through. A failure is reported to `onAfterCommitFailure` and changes
 * nothing else. `idle` waits for the work in progress, so a server can let it finish.
 */
export class DomainEventBus {
    private readonly listeners = new Map<
        DomainEventType,
        ReadonlyArray<DomainEventListener<DomainEventType>>
    >();
    private readonly running = new Set<Promise<void>>();

    constructor(private readonly onAfterCommitFailure: AfterCommitFailure) {}

    /** Adds a listener of `type`, after those already registered. */
    listen<Type extends DomainEventType>(type: Type, listener: DomainEventListener<Type>): void {
        const ofType: DomainEventListener<DomainEventType> = (event, context) =>
            isOfType(event, type) ? listener(event, context) : undefined;
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), ofType]);
    }

    /**
     * Runs `work` in a unit of work of `unitOfWork`, with a publisher of its own. Delivers what it
     * published before the commit, and starts the after-commit work it asked for once the commit
     * succeeded. Throws what the unit of work throws, and what a listener throws.
     */
    async run<Result>(
        unitOfWork: Pick<UnitOfWork, "run">,
        work: (repositories: Repositories, domainEvents: DomainEventPublisher) => Promise<Result>
    ): Promise<Result> {
        const { result, afterCommit } = await unitOfWork.run((repositories) =>
            this.publishing(repositories, (published) => work(repositories, published))
        );

        this.start(afterCommit);
        return result;
    }

    /**
     * The same with NotingUnitOfWork.runNoting: a listener that throws fails the work too, and
     * nothing of work that failed is delivered or started, though its note is saved.
     */
    async runNoting<Result>(
        unitOfWork: Pick<NotingUnitOfWork, "runNoting">,
        work: (
            repositories: Repositories,
            domainEvents: DomainEventPublisher,
            keepLocks: () => Promise<void>
        ) => Promise<Result>,
        note: FailureNote<Result>
    ): Promise<Result> {
        const { result, afterCommit } = await unitOfWork.runNoting<Published<Result>>(
            (repositories, keepLocks) =>
                this.publishing(repositories, (published) =>
                    work(repositories, published, keepLocks)
                ),
            async (error, repositories) => ({
                result: await note(error, repositories),
                afterCommit: [],
            })
        );

        this.start(afterCommit);
        return result;
    }

    /** Resolves once the after-commit work in progress has finished, also any started meanwhile. */
    async idle(): Promise<void> {
        while (this.running.size > 0) {
            await Promise.all(this.running);
        }
    }

    /** Runs one try of `work` and delivers what it published. */
    private async publishing<Result>(
        repositories: Repositories,
        work: (domainEvents: DomainEventPublisher) => Promise<Result>
    ): Promise<Published<Result>> {
        // Made for each try, so one that is run again starts with nothing.
        const published = new PublishedEvents();
        const result = await work(published);

        return { result, afterCommit: await this.deliver(published.close(), repositories) };
    }

    private async deliver(
        events: ReadonlyArray<DomainEvent>,
        repositories: Repositories
    ): Promise<Array<PendingWork>> {
        const afterCommit: Array<PendingWork> = [];
        const beforeCommit: Array<BeforeCommit> = [];
        let delivering = true;
        const whileDelivering = () => {
            if (!delivering) {
                throw new Error("ask for work around the commit while the listener runs");
            }
        };
        try {
            for (const event of events) {
                const context: ListenerContext = {
                    repositories,
                    afterCommit: (work) => {
                        whileDelivering();
                        afterCommit.push({ type: event.type, work });
                    },
                    beforeCommit: (work) => {
                        whileDelivering();
                        beforeCommit.push(work);
                    },
                };
                for (const listener of this.listeners.get(event.type) ?? []) {
                    await listener(event, context);
                }
            }
            // One after the other, also what before-commit work asks for meanwhile.
            for (let index = 0; index < beforeCommit.length; index += 1) {
                await beforeCommit[index]();
            }
        } finally {
            delivering = false;
        }

        return afterCommit;
    }

    private start(afterCommit: ReadonlyArray<PendingWork>): void {
        for (const { type, work } of afterCommit) {
            // Each on its own, so one that fails or hangs holds up no other.
            const running: Promise<void> = Promise.resolve()
                .then(work)
                .catch((error: unknown) => this.onAfterCommitFailure(error, type))
                // A report that fails has nobody left to tell.
                .catch(() => {})
                .finally(() => this.running.delete(running));
            this.running.add(running);
        }
    }
}

function isOfType<Type extends DomainEventType>(
    event: DomainEvent,
    type: Type
): event is DomainEvent<Type> {
    return event.type === type;
}

/** The events of one try, until it hands them over for delivery. */
class PublishedEvents implements DomainEventPublisher {
    private events: Array<DomainEvent> | null = [];

    publish<Type extends DomainEventType>(type: Type, payload: DomainEvents[Type]): void {
        if (!this.events) {
            throw new Error("events are published while the work runs, not after");
        }
        this.events.push({ type, payload });
    }

    close(): ReadonlyArray<DomainEvent> {
        const events = this.events ?? [];
        this.events = null;
        return events;
    }
}
