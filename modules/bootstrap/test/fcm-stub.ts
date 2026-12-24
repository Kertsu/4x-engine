import type { FcmConfig } from "../src/notification/fcm-notification-adapter.js";
import { startGoogleStub, type StubRequest, type StubResponse } from "./google-stub.js";

export const FCM_PROJECT = "stub-game";
export const FCM_SENDER = "pushes@example.test";
export const SEND_PATH = `/v1/projects/${FCM_PROJECT}/messages:send`;
/** In every text of the stub's refusals: nothing of Google's answers may get anywhere. */
export const FCM_SECRET = "Qzvxanswer";

/** An answer as FCM refuses with, its error code in the details. */
export function fcmError(
    status: number,
    errorCode?: string,
    headers?: Record<string, string>
): StubResponse {
    const details = errorCode
        ? [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }]
        : [];

    return {
        status,
        headers,
        body: { error: { code: status, message: FCM_SECRET, status: FCM_SECRET, details } },
    };
}

/** The answer of a used-up quota, which says whose it is in `message`, or in its violations. */
export function quotaError(message: string, violation = "quota"): StubResponse {
    const type = "type.googleapis.com/google";

    return {
        status: 429,
        body: {
            error: {
                code: 429,
                message,
                status: "RESOURCE_EXHAUSTED",
                details: [
                    { "@type": `${type}.firebase.fcm.v1.FcmError`, errorCode: "QUOTA_EXCEEDED" },
                    {
                        "@type": `${type}.rpc.QuotaFailure`,
                        violations: [{ subject: "stub", description: violation }],
                    },
                ],
            },
        },
    };
}

export type SentMessage = {
    token: string;
    data: Record<string, string>;
    android?: object;
    apns?: { headers: Record<string, string> };
};

function messageOf({ body }: StubRequest): SentMessage {
    const { message }: { message: SentMessage } = JSON.parse(body);
    return message;
}

/**
 * FCM and Google's sign-in on this machine. It gives the access tokens `access-1`, `access-2` and so
 * on, and takes every message, unless `respond` answers one otherwise.
 */
export async function startFcmStub() {
    const stub = {
        respond: (_message: SentMessage, _request: StubRequest) =>
            undefined as StubResponse | Promise<StubResponse> | undefined,
        signIn: undefined as (() => StubResponse | Promise<StubResponse>) | undefined,
    };
    let signIns = 0;
    const google = await startGoogleStub(
        async (request) => {
            if (request.url.pathname === "/token") {
                signIns += 1;
                const token = { access_token: `access-${signIns}`, expires_in: 3600 };
                return (await stub.signIn?.()) ?? { body: token };
            }
            const message = messageOf(request);
            const name = `projects/${FCM_PROJECT}/messages/1`;
            return (await stub.respond(message, request)) ?? { body: { name } };
        },
        { client_email: FCM_SENDER, project_id: FCM_PROJECT }
    );
    const config: FcmConfig = {
        serviceAccountKeyPath: google.serviceAccountKeyPath,
        endpoints: { fcmOrigin: google.origin, tokenUrl: google.tokenUrl },
    };
    const sends = () => google.requests.filter(({ url }) => url.pathname !== "/token");

    return Object.assign(stub, {
        config,
        publicKey: google.publicKey,
        close: () => google.close(),
        signIns: () => google.requests.filter(({ url }) => url.pathname === "/token"),
        sends,
        /** The messages it was sent, whatever it answered. */
        messages: () => sends().map(messageOf),
    });
}
