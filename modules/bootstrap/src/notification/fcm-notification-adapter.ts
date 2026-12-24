import {
    MS_PER_SECOND,
    SECONDS_PER_HOUR,
    type Clock,
    type NotificationAdapter,
    type NotificationMessage,
    type NotificationSendResult,
    type NotificationTarget,
} from "@4x-engine/core";
import { z } from "zod";

import { GOOGLE_TOKEN_URL, GoogleServiceAccount } from "../google/google-service-account.js";
import type { FcmProblem } from "./fcm-log.js";
import { fcmRequest } from "./fcm-message.js";
import { RequestSlots } from "./request-slots.js";
import { SendPauses } from "./send-pauses.js";

const FCM_ENDPOINTS = { fcmOrigin: "https://fcm.googleapis.com", tokenUrl: GOOGLE_TOKEN_URL };
/** Sending messages, and nothing else of the project. */
const MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_ERROR_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";

/**
 * What Google writes when the used-up quota is that of the device, on Android and for an iPhone.
 * Any other is the project's, and asks for fewer messages overall.
 */
const DEVICE_QUOTA = /device quota exceeded|for this device token/i;

/**
 * How many requests to FCM run at once, each on a connection of its own. A batch of 50 pushes to 2
 * devices each goes out side by side; more wait their turn.
 */
export const MAX_FCM_REQUESTS = 100;

/** How long FCM wants to be left alone after a 429 that doesn't say. */
const DEFAULT_PAUSE_SECONDS = 60;

/** The longest pause it is given, whatever it says: no push is tried for that long. */
const MAX_PAUSE_SECONDS = SECONDS_PER_HOUR;

/** Such as `my-game-1a2b3`; an old one may belong to a domain, as `example.com:my-game`. */
const GOOGLE_PROJECT_ID = /^([a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

const UNAUTHENTICATED = 401;
const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;

/** What became of a push for one device. One to try again throws `FcmSendFailed` instead. */
type TargetOutcome =
    | "taken"
    /** The device gets too many messages for now. */
    | "busy"
    /** The token will never work again. */
    | "dead"
    /** No later try would work, but that says nothing about the token. */
    | "refused";

/** What each error code of FCM leads to. The HTTP status decides for an answer without one. */
const OUTCOMES = {
    UNREGISTERED: "dead",
    // Google doesn't say to forget the token: more likely the server has the wrong project's key.
    SENDER_ID_MISMATCH: "refused",
    INVALID_ARGUMENT: "refused",
    THIRD_PARTY_AUTH_ERROR: "refused",
    QUOTA_EXCEEDED: "retry",
    UNAVAILABLE: "retry",
    INTERNAL: "retry",
} as const satisfies Record<string, "dead" | "refused" | "retry">;

type FcmErrorCode = keyof typeof OUTCOMES;

const ErrorAnswerSchema = z.object({
    error: z.object({
        message: z.string().catch(""),
        details: z
            .array(
                z.object({
                    "@type": z.string(),
                    errorCode: z.unknown().optional(),
                    /** Of a google.rpc.QuotaFailure. */
                    violations: z.array(z.object({ description: z.string().catch("") })).catch([]),
                })
            )
            .catch([]),
    }),
});

/** What the adapter reads from a refusal; nothing else of it is kept. */
type Refusal = {
    /** Null when the answer has none that the adapter knows. */
    code: FcmErrorCode | null;
    /** Whether the answer says that it is the device that gets too many messages. */
    deviceQuota: boolean;
};

export type FcmConfig = {
    /** Path to the JSON key of a service account that may send messages. */
    serviceAccountKeyPath: string;
    /** The Firebase project; by default the one of the key. */
    projectId?: string;
    /** For tests. */
    endpoints?: typeof FCM_ENDPOINTS;
};

/** A push that a later try may get through. Names only the reason. */
class FcmSendFailed extends Error {
    constructor(reason: string) {
        super(`FCM didn't take the push (${reason})`);
    }
}

/**
 * Sends pushes through Firebase Cloud Messaging, one request for each device (see "FCM" in
 * docs/content-pack/notifications.md). The constructor throws when the key can't be used, or when
 * neither the configuration nor the key names a project that can be one. It says where the wrong
 * one stands and never repeats it, since it may be a key.
 */
export class FcmNotificationAdapter implements NotificationAdapter {
    private readonly serviceAccount: GoogleServiceAccount;
    private readonly sendUrl: string;
    private readonly slots = new RequestSlots(MAX_FCM_REQUESTS);
    private readonly pauses: SendPauses;

    constructor(
        { serviceAccountKeyPath, projectId, endpoints = FCM_ENDPOINTS }: FcmConfig,
        private readonly clock: Clock,
        /** Told of everything that keeps a push from a device, but for tokens that have ended. */
        private readonly onProblem: (problem: FcmProblem) => void = () => {}
    ) {
        this.serviceAccount = new GoogleServiceAccount(
            {
                keyPath: serviceAccountKeyPath,
                variable: "FCM_SERVICE_ACCOUNT_KEY",
                scope: MESSAGING_SCOPE,
                tokenUrl: endpoints.tokenUrl,
                operation: "FCM token exchange",
            },
            clock
        );
        const project = projectId ?? this.serviceAccount.projectId;
        if (!project) {
            throw new Error("FCM_PROJECT_ID must be set, as the service-account key names none");
        }
        if (!GOOGLE_PROJECT_ID.test(project)) {
            const place = projectId
                ? "FCM_PROJECT_ID"
                : "The project_id in the key of FCM_SERVICE_ACCOUNT_KEY";
            throw new Error(`${place} must be the id of a Firebase project, such as "my-game"`);
        }
        this.sendUrl = new URL(
            `/v1/projects/${encodeURIComponent(project)}/messages:send`,
            endpoints.fcmOrigin
        ).href;
        this.pauses = new SendPauses(clock);
    }

    /**
     * Waits for every device before it rejects, so nothing of the push is under way when the
     * dispatcher plans the next try. While FCM wants no requests at all, it sends to none. A device
     * that gets too many messages misses a push that another one took, which would only get it again
     * with the next try. When none took it, the push is tried again for the busy one.
     */
    async send(
        message: NotificationMessage,
        targets: ReadonlyArray<NotificationTarget>,
        signal: AbortSignal
    ): Promise<NotificationSendResult> {
        this.requireNotPaused();
        const accessToken = await this.signIn();
        const settled = await Promise.allSettled(
            targets.map((target) => this.sendTo(message, target, accessToken, signal))
        );
        const outcomes = settled.map((result) => {
            if (result.status === "rejected") {
                throw result.reason;
            }
            return result.value;
        });
        if (outcomes.includes("busy") && !outcomes.includes("taken")) {
            // What made it busy was told already.
            throw new FcmSendFailed("QUOTA_EXCEEDED");
        }

        const dead = targets.filter((_target, index) => outcomes[index] === "dead");
        return { deadTokens: dead.map(({ token }) => token) };
    }

    private async signIn(): Promise<string> {
        try {
            return await this.serviceAccount.getAccessToken();
        } catch (error) {
            // Its message names the operation and the HTTP status, and nothing else.
            const reason = error instanceof Error ? error.message : "FCM token exchange failed";
            throw this.failure(reason);
        }
    }

    private async sendTo(
        message: NotificationMessage,
        target: NotificationTarget,
        accessToken: string,
        signal: AbortSignal
    ): Promise<TargetOutcome> {
        let answer: { status: number; body: string; retryAfter: string | null } | "busy";
        try {
            answer = await this.slots.run(signal, async () => {
                // One that ran before it may have been told to pause.
                this.requireNotPaused();
                if (this.pauses.isTokenPaused(target.token)) {
                    return "busy";
                }
                const response = await fetch(this.sendUrl, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${accessToken}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify(fcmRequest(message, target, this.clock.now())),
                    redirect: "error",
                    signal,
                });
                return {
                    status: response.status,
                    body: await response.text(),
                    retryAfter: response.headers.get("retry-after"),
                };
            });
        } catch (error) {
            if (error instanceof FcmSendFailed) {
                throw error;
            }
            throw this.failure(signal.aborted ? "TIMEOUT" : "UNREACHABLE");
        }

        if (answer === "busy") {
            return answer;
        }
        const { status, body, retryAfter } = answer;
        if (status === 200) {
            return "taken";
        }
        const { code, deviceQuota } = refusalOf(body);
        const outcome = code ? OUTCOMES[code] : outcomeOfStatus(status);
        const reason = code ?? `HTTP ${status}`;
        if (outcome === "retry") {
            if (!code && status === UNAUTHENTICATED) {
                this.serviceAccount.forgetAccessToken(accessToken);
            }
            this.pause(deviceQuota ? target.token : null, status, retryAfter);
            if (deviceQuota) {
                this.onProblem({ reason });
                return "busy";
            }
            throw this.failure(reason);
        }

        // Tokens end all the time, as when an app is removed: nothing an operator has to see.
        if (code !== "UNREGISTERED") {
            this.onProblem(
                code === "INVALID_ARGUMENT" ? { reason, type: message.type } : { reason }
            );
        }
        return outcome;
    }

    /**
     * Keeps to the time FCM asks for: for every device, or for `token` alone when that gets too many
     * messages. Otherwise one player could stop everybody's pushes.
     */
    private pause(token: string | null, status: number, retryAfter: string | null): void {
        const asked = this.secondsUntil(retryAfter);
        const seconds = asked ?? (status === TOO_MANY_REQUESTS ? DEFAULT_PAUSE_SECONDS : 0);
        const ms = Math.min(seconds, MAX_PAUSE_SECONDS) * MS_PER_SECOND;
        if (ms === 0) {
            return;
        }
        if (token === null) {
            this.pauses.pauseAll(ms);
        } else {
            this.pauses.pauseToken(token, ms);
        }
    }

    /** The value of a Retry-After header, seconds or a date, in seconds from now; null for none. */
    private secondsUntil(retryAfter: string | null): number | null {
        if (retryAfter === null) {
            return null;
        }
        if (/^\d+$/.test(retryAfter)) {
            return Number(retryAfter);
        }

        const at = Date.parse(retryAfter);
        return Number.isNaN(at)
            ? null
            : Math.max((at - this.clock.now().getTime()) / MS_PER_SECOND, 0);
    }

    private requireNotPaused(): void {
        if (this.pauses.isAllPaused()) {
            // What led to the pause was told already.
            throw new FcmSendFailed("paused");
        }
    }

    /** Tells of the reason, and gives the error to reject with. */
    private failure(reason: string): FcmSendFailed {
        this.onProblem({ reason });
        return new FcmSendFailed(reason);
    }
}

/** What an answer without an error code of FCM leads to: only a token's own code makes it dead. */
function outcomeOfStatus(status: number): "refused" | "retry" {
    const mayWorkLater =
        // The access token ended early, or was taken back: the next try signs in again.
        status === UNAUTHENTICATED ||
        status === REQUEST_TIMEOUT ||
        status === TOO_MANY_REQUESTS ||
        status >= SERVER_ERROR;

    return mayWorkLater ? "retry" : "refused";
}

function refusalOf(body: string): Refusal {
    let json: unknown;
    try {
        json = JSON.parse(body);
    } catch {
        return { code: null, deviceQuota: false };
    }
    const answer = ErrorAnswerSchema.safeParse(json);
    if (!answer.success) {
        return { code: null, deviceQuota: false };
    }

    const { message, details } = answer.data.error;
    const code = details.find((detail) => detail["@type"] === FCM_ERROR_TYPE)?.errorCode;
    const texts = [
        message,
        ...details.flatMap(({ violations }) => violations.map(({ description }) => description)),
    ];
    return {
        code: isFcmErrorCode(code) ? code : null,
        deviceQuota: code === "QUOTA_EXCEEDED" && texts.some((text) => DEVICE_QUOTA.test(text)),
    };
}

function isFcmErrorCode(code: unknown): code is FcmErrorCode {
    return typeof code === "string" && Object.hasOwn(OUTCOMES, code);
}
