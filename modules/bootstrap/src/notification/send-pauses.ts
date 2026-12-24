import type { Clock } from "@4x-engine/core";

type Pause = { from: number; until: number };

/**
 * How long the push service wants no more requests: at all, or for one token. A pause counts from
 * when it was asked for, so one that a wrong clock dated ahead ends once the clock is put right.
 */
export class SendPauses {
    private all: Pause | null = null;
    private readonly byToken = new Map<string, Pause>();

    constructor(private readonly clock: Clock) {}

    pauseAll(ms: number): void {
        this.all = this.longer(this.all, ms);
    }

    pauseToken(token: string, ms: number): void {
        for (const [paused, pause] of this.byToken) {
            if (!this.holds(pause)) {
                this.byToken.delete(paused);
            }
        }
        this.byToken.set(token, this.longer(this.byToken.get(token) ?? null, ms));
    }

    isAllPaused(): boolean {
        return this.holds(this.all);
    }

    /** Whether `token` has a pause of its own. */
    isTokenPaused(token: string): boolean {
        return this.holds(this.byToken.get(token) ?? null);
    }

    /** A pause from now on, or `current` if that lasts longer. */
    private longer(current: Pause | null, ms: number): Pause {
        const from = this.clock.now().getTime();
        const until = from + ms;

        return current && this.holds(current) && current.until > until ? current : { from, until };
    }

    private holds(pause: Pause | null): boolean {
        const now = this.clock.now().getTime();

        return pause !== null && pause.from <= now && now < pause.until;
    }
}
