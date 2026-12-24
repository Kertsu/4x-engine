/**
 * Whether the server works now, as one signal for its loops, its maintenance passes and its live
 * sockets: aborted for good with `halted`, and for a while between `pause` and `resume`. An aborted
 * signal stays so, and after a resume `signal` gives a new one. So take it when a pass or a
 * socket starts, and keep it to its end: work that was in progress at a pause starts nothing more,
 * even when the server works again by then.
 */
export class WorkPause {
    private paused = new AbortController();
    private current: AbortSignal;

    constructor(private readonly halted: AbortSignal) {
        this.current = AbortSignal.any([halted, this.paused.signal]);
    }

    /** Aborted while the server works on nothing, with why as its reason. */
    readonly signal = (): AbortSignal => (this.halted.aborted ? this.halted : this.current);

    /**
     * Aborted by the pause that runs, or by the next one, and by nothing else: work that keeps the
     * one of the moment it was asked for knows of every pause since.
     */
    readonly pauseSignal = (): AbortSignal => this.paused.signal;

    /** Why the server pauses, if it does. */
    get reason(): Error | undefined {
        return this.paused.signal.aborted ? this.paused.signal.reason : undefined;
    }

    /** Stops the work until `resume`, for `reason`. Does nothing while it is paused. */
    pause(reason: Error): void {
        this.paused.abort(reason);
    }

    /** Lets the server work again, unless it halted for good. Does nothing unless it is paused. */
    resume(): void {
        if (this.paused.signal.aborted) {
            this.paused = new AbortController();
            this.current = AbortSignal.any([this.halted, this.paused.signal]);
        }
    }
}
