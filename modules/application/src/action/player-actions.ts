import { AsyncLocalStorage } from "node:async_hooks";

import {
    ActionErrors,
    SessionRevoked,
    type Clock,
    type ContentPack,
    type PlayerAction,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedBase } from "../base/base-settlement.js";
import type { BaseView } from "../base/base-view.js";
import { readBase } from "../base/read-base.js";
import type { DomainEventBus, DomainEventPublisher } from "../domain-event/domain-event-bus.js";

/** The action a changing route is carrying out. */
type CurrentAction = PlayerAction & {
    /** Set once its change is committed, or recognised as a repeat. */
    done: boolean;
    onRepeat: () => void;
};

/**
 * What an action may save as its result. A base must not be in it, because a repeat shows the base
 * as it is now, and a date wouldn't come back as one.
 */
export type Savable<Result> = Result extends BaseView | Date
    ? never
    : Result extends object
      ? { [Key in keyof Result]: Savable<Result[Key]> }
      : Result;

/** What the player gets, and the part of it that a repeat needs: null when it needs nothing. */
export type ActionOutcome<Answer, Saved> = { answer: Answer; saved: Saved & Savable<Saved> };

/** An action's repositories, and where it publishes its domain events (see DomainEventBus). */
export type ActionRepositories = Repositories & { domainEvents: DomainEventPublisher };

export type ActionWork<Result> = (repositories: ActionRepositories) => Promise<Result>;

/**
 * Carries out what players ask for, each action once. The action's key is the first thing its
 * transaction writes, so the change and the key are saved together or not at all, and a second
 * copy waits for the first, for about a second at most. A repeat changes nothing.
 *
 * A changing route runs inside `within`. There, an action has one unit of work, started here, and
 * starting any other fails. So a service that forgets the key can't change anything.
 *
 * The action's work publishes domain events through its repositories; a repeat runs no work, so
 * it publishes nothing and starts no after-commit work.
 */
export class PlayerActions {
    private readonly current = new AsyncLocalStorage<CurrentAction>();

    /** What every service uses for work that isn't an action, such as a read. */
    readonly otherWork: UnitOfWork;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly domainEvents: DomainEventBus
    ) {
        this.otherWork = this.notInAnAction(unitOfWork);
    }

    /** `unitOfWork` for work that isn't an action: inside one, each unit fails before it starts. */
    notInAnAction(unitOfWork: UnitOfWork): UnitOfWork {
        return {
            run: (work) => this.outsideAnAction(() => unitOfWork.run(work)),
            runWithoutWorkLock: (work) =>
                this.outsideAnAction(() => unitOfWork.runWithoutWorkLock(work)),
            runLong: (work) => this.outsideAnAction(() => unitOfWork.runLong(work)),
            runAlone: (work) => this.outsideAnAction(() => unitOfWork.runAlone(work)),
            tryAlone: (work) => this.outsideAnAction(() => unitOfWork.tryAlone(work)),
        };
    }

    /** Runs `route` as `action`. Calls `onRepeat` before it answers if this isn't the first time. */
    within<Answer>(
        action: PlayerAction,
        onRepeat: () => void,
        route: () => Promise<Answer>
    ): Promise<Answer> {
        return this.current.run({ ...action, done: false, onRepeat }, route);
    }

    /**
     * Carries out the current action with `work`, or answers a repeat of it with `repeat`, from
     * what the first one saved. Both run in the transaction that holds the key.
     *
     * Throws `IDEMPOTENCY_KEY_REUSED` when the key belongs to a different action, whatever `work`
     * throws, and `SESSION_REVOKED` (`deletion`) when the account was deleted while the work
     * waited for its locks. Nothing is saved then, not the key either.
     */
    async run<Answer, Saved>(
        work: ActionWork<ActionOutcome<Answer, Saved>>,
        repeat: (repositories: Repositories, saved: Saved) => Promise<Answer>
    ): Promise<Answer> {
        const action = this.current.getStore();
        if (!action) {
            throw new Error("an action needs a key, so it can only run in a changing route");
        }
        if (action.done) {
            throw new Error("an action has one unit of work, which saves its key and its change");
        }

        const { answer, repeated } = await this.domainEvents.run(
            this.unitOfWork,
            async (repositories, domainEvents) => {
                const { actionKeys } = repositories;
                const earlier = await actionKeys.claim<Saved>(action, this.clock.now());
                if (earlier) {
                    if (earlier.requestHash !== action.requestHash) {
                        throw ActionErrors.IDEMPOTENCY_KEY_REUSED(
                            "this key was used for another action"
                        );
                    }

                    return { answer: await repeat(repositories, earlier.result), repeated: true };
                }

                const outcome = await work({ ...repositories, domainEvents });
                // After the work's locks: a deletion that held them has committed by now.
                if (await repositories.accounts.isDeleted(action.accountId)) {
                    throw new SessionRevoked("deletion");
                }
                if (outcome.saved !== null) {
                    await actionKeys.saveResult(action, outcome.saved);
                }
                return { answer: outcome.answer, repeated: false };
            }
        );

        action.done = true;
        if (repeated) {
            action.onRepeat();
        }
        return answer;
    }

    /**
     * An action whose answer is the account's base. Nothing is saved besides the key: a repeat
     * gets the base as it is now. Throws `NOT_FOUND` for a base the account doesn't own.
     */
    runForBase(accountId: string, baseId: string, work: ActionWork<BaseView>): Promise<BaseView> {
        return this.run<BaseView, null>(
            async (repositories) => ({ answer: await work(repositories), saved: null }),
            (repositories) => readBase(this.pack, this.clock, repositories, { accountId, baseId })
        );
    }

    /**
     * An action of the account's base whose whole answer is its result, such as what was claimed.
     * A repeat gets the same one. Throws `NOT_FOUND` on a repeat for a base the account no longer
     * owns; `work` checks that itself the first time.
     */
    runForResult<Result>(
        accountId: string,
        baseId: string,
        work: ActionWork<Result & Savable<Result>>
    ): Promise<Result> {
        return this.run<Result, Result>(
            async (repositories) => {
                const result = await work(repositories);
                return { answer: result, saved: result };
            },
            async ({ bases }, result) => {
                requireOwnedBase(await bases.findIdentity(baseId), accountId);
                return result;
            }
        );
    }

    private outsideAnAction<Result>(start: () => Promise<Result>): Promise<Result> {
        if (this.current.getStore()) {
            return Promise.reject(
                new Error("a changing route may only use PlayerActions, which saves its key")
            );
        }

        return start();
    }
}
