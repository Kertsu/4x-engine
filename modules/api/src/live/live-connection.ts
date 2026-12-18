import type { WebSocket } from "ws";

/** What a connection uses of its socket. */
type Socket = Pick<
    WebSocket,
    "on" | "once" | "close" | "terminate" | "ping" | "send" | "readyState" | "bufferedAmount"
>;

/** The ready state of a socket that is open. */
const OPEN = 1;

/** Node runs a longer timer at once, so a later moment is reached in steps of this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What a slow reader may leave unsent before it is dropped: far more than a burst of doorbells. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * One live socket, for one base of one session. Messages that arrive before its hello wait and
 * follow it, so the hello always comes first. A reader that leaves too much unsent is dropped, so
 * it can't fill the server's memory.
 */
export class LiveConnection {
    private queued: Array<string> | null = [];
    private unansweredPings = 0;
    private readonly cleanups: Array<() => void> = [];
    private closed = false;
    /** Whether the server has asked the socket to close, or it has. */
    private ending = false;

    constructor(
        private readonly socket: Socket,
        readonly sessionId: string
    ) {
        socket.on("pong", () => (this.unansweredPings = 0));
        socket.once("close", () => {
            this.closed = true;
            this.queued = null;
            for (const cleanup of this.cleanups.splice(0)) {
                cleanup();
            }
        });
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** Whether it has closed, or is closing at the server's request. */
    get isEnding(): boolean {
        return this.ending || this.closed;
    }

    /** Runs `cleanup` once the socket has closed, or now if it has. */
    onClose(cleanup: () => void): void {
        if (this.closed) {
            cleanup();
        } else {
            this.cleanups.push(cleanup);
        }
    }

    /** Sends the hello, then whatever arrived before it. */
    open(hello: object): void {
        const queued = this.queued ?? [];
        this.queued = null;
        this.write(JSON.stringify(hello));
        for (const message of queued) {
            this.write(message);
        }
    }

    send(message: object): void {
        if (this.isEnding) {
            return;
        }
        const text = JSON.stringify(message);
        if (this.queued) {
            this.queued.push(text);
        } else {
            this.write(text);
        }
    }

    close(code: number, reason: string): void {
        if (!this.isEnding) {
            this.ending = true;
            this.socket.close(code, reason);
        }
    }

    /** Ends the socket at once, without the closing handshake. */
    terminate(): void {
        this.ending = true;
        this.socket.terminate();
    }

    /**
     * Pings the client, or drops the socket when `allowedMisses` pings in a row went unanswered.
     */
    ping(allowedMisses: number): void {
        if (this.unansweredPings >= allowedMisses) {
            this.terminate();
            return;
        }
        this.unansweredPings += 1;
        this.socket.ping();
    }

    /** Runs `then` after `milliseconds`, unless the socket has closed by then. */
    after(milliseconds: number, then: () => void): void {
        let timer: NodeJS.Timeout;
        const wait = (left: number) => {
            const step = Math.min(left, MAX_TIMER_MS);
            timer = setTimeout(() => (left > step ? wait(left - step) : then()), step).unref();
        };
        wait(milliseconds);
        this.onClose(() => clearTimeout(timer));
    }

    private write(text: string): void {
        if (this.isEnding || this.socket.readyState !== OPEN) {
            return;
        }
        if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
            this.terminate();
            return;
        }
        this.socket.send(text);
    }
}
