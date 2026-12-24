import { setImmediate } from "node:timers/promises";

import { addSeconds, type NotificationMessage, type NotificationTrigger } from "@4x-engine/core";
import { expect, it, onTestFinished, vi } from "vitest";

import type { FcmProblem } from "../src/notification/fcm-log.js";
import {
    FcmNotificationAdapter,
    MAX_FCM_REQUESTS,
    type FcmConfig,
} from "../src/notification/fcm-notification-adapter.js";
import { SendPauses } from "../src/notification/send-pauses.js";
import {
    FCM_PROJECT,
    FCM_SECRET,
    FCM_SENDER,
    fcmError,
    quotaError,
    SEND_PATH,
    startFcmStub,
} from "./fcm-stub.js";
import { startGoogleStub } from "./google-stub.js";

vi.setConfig({ testTimeout: 60_000 });

const START = new Date("2026-01-01T00:00:00Z");
const never = new AbortController().signal;

const attack = {
    id: "00000000-0000-4000-8000-000000000001",
    type: "attack.incoming",
    baseId: "base-1",
    worldId: "world-1",
    data: { attackerBaseId: "base-2", arrivesAt: "2026-01-01T00:10:00.000Z" },
    createdAt: START,
} satisfies NotificationMessage;

const phone = (name: string, platform: "android" | "ios" | "web" = "android") => ({
    deviceId: name,
    platform,
    token: `token-${name}`,
});

async function start(config: Partial<FcmConfig> = {}) {
    const fcm = await startFcmStub();
    onTestFinished(() => fcm.close());
    const time = { now: START };
    const problems: Array<FcmProblem> = [];
    const adapter = new FcmNotificationAdapter(
        { ...fcm.config, ...config },
        { now: () => time.now },
        (problem) => problems.push(problem)
    );
    const send = (
        targets = [phone("a")],
        message: NotificationMessage = attack,
        signal: AbortSignal = never
    ) => adapter.send(message, targets, signal);

    return { fcm, time, problems, send };
}

it("sends each device a message of its own, with data alone and every value a string", async () => {
    const { fcm, problems, send } = await start();

    await expect(send([phone("a"), phone("i", "ios"), phone("w", "web")])).resolves.toEqual({
        deadTokens: [],
    });

    const data = {
        id: attack.id,
        type: "attack.incoming",
        baseId: "base-1",
        worldId: "world-1",
        data: '{"attackerBaseId":"base-2","arrivesAt":"2026-01-01T00:10:00.000Z"}',
        createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(fcm.messages().toSorted((a, b) => (a.token < b.token ? -1 : 1))).toEqual([
        { token: "token-a", data, android: { priority: "HIGH", ttl: "600s" } },
        {
            token: "token-i",
            data,
            apns: {
                headers: {
                    "apns-push-type": "background",
                    "apns-priority": "5",
                    "apns-expiration": "1767226200",
                },
                payload: { aps: { "content-available": 1 } },
            },
        },
        { token: "token-w", data, webpush: { headers: { TTL: "600", Urgency: "high" } } },
    ]);
    const [request] = fcm.sends();
    expect([request.method, request.url.pathname]).toEqual(["POST", SEND_PATH]);
    expect(request.headers).toMatchObject({
        authorization: "Bearer access-1",
        "content-type": "application/json",
    });
    expect(problems).toEqual([]);
});

const DAY = 24 * 60 * 60;

it.each<[NotificationTrigger, NotificationMessage["data"], string, number]>([
    ["attack.incoming", { arrivesAt: "2026-01-01T00:00:59.900Z" }, "HIGH", 59],
    ["rally.incoming", { arrivesAt: "2026-01-03T00:00:00Z" }, "HIGH", 2 * DAY],
    // Landed already: a phone that is on may still hear of it, no other.
    ["attack.incoming", { arrivesAt: "2025-12-31T23:00:00Z" }, "HIGH", 0],
    // A scout is pushed as it arrives, and transfers and marches are news of what has arrived.
    ["scout.incoming", { arrivesAt: "2026-01-01T00:00:00Z" }, "HIGH", DAY],
    ["transfer.received", { arrivesAt: "2026-01-01T00:00:00Z" }, "NORMAL", DAY],
    ["march.returned", {}, "NORMAL", DAY],
    ["job.done", { kind: "build", slot: 1 }, "NORMAL", DAY],
    ["alliance.invite", { expiresAt: "2026-01-04T00:00:00Z" }, "NORMAL", 3 * DAY],
    ["alliance.invite", { expiresAt: "2026-06-01T00:00:00Z" }, "NORMAL", 28 * DAY],
    ["alliance.request", {}, "NORMAL", DAY],
    ["alliance.joined", {}, "NORMAL", DAY],
])("sends %s with %j as %s, kept for %d seconds", async (type, data, priority, seconds) => {
    const { fcm, send } = await start();

    await send([phone("a"), phone("i", "ios")], { ...attack, type, data });

    const messages = fcm.messages();
    expect(messages.find(({ android }) => android)?.android).toEqual({
        priority,
        ttl: `${seconds}s`,
    });
    const until = seconds && addSeconds(START, seconds).getTime() / 1000;
    expect(messages.find(({ apns }) => apns)?.apns?.headers["apns-expiration"]).toBe(String(until));
});

it("reports the tokens that ended, and keeps those of another sender or that FCM can't read", async () => {
    const { fcm, problems, send } = await start();
    fcm.respond = ({ token }) =>
        ({
            "token-gone": fcmError(404, "UNREGISTERED"),
            "token-foreign": fcmError(403, "SENDER_ID_MISMATCH"),
            "token-odd": fcmError(400, "INVALID_ARGUMENT"),
        })[token];

    const targets = ["gone", "fine", "foreign", "odd"].map((name) => phone(name));

    await expect(send(targets)).resolves.toEqual({ deadTokens: ["token-gone"] });
    expect(problems).toHaveLength(2);
    expect(problems).toEqual(
        expect.arrayContaining([
            { reason: "SENDER_ID_MISMATCH" },
            { reason: "INVALID_ARGUMENT", type: "attack.incoming" },
        ])
    );
});

it.each([
    ["INVALID_ARGUMENT", 400, "INVALID_ARGUMENT"],
    ["THIRD_PARTY_AUTH_ERROR", 401, "THIRD_PARTY_AUTH_ERROR"],
    // As every push gets it when the server has the key of another project.
    ["SENDER_ID_MISMATCH", 403, "SENDER_ID_MISMATCH"],
    // The project is wrong, or the account may not send: not a word about the token.
    [undefined, 403, "HTTP 403"],
    [undefined, 404, "HTTP 404"],
    ["UNSPECIFIED_ERROR", 400, "HTTP 400"],
])("gives up on %s (HTTP %d), and keeps the token", async (code, status, reason) => {
    const { fcm, problems, send } = await start();
    fcm.respond = () => fcmError(status, code);

    await expect(send()).resolves.toEqual({ deadTokens: [] });

    expect(problems).toEqual([expect.objectContaining({ reason })]);
    // The access token is as good as before.
    await send();
    expect(fcm.signIns()).toHaveLength(1);
});

it.each([
    ["QUOTA_EXCEEDED", 429, "QUOTA_EXCEEDED"],
    ["UNAVAILABLE", 503, "UNAVAILABLE"],
    ["INTERNAL", 500, "INTERNAL"],
    [undefined, 408, "HTTP 408"],
    [undefined, 429, "HTTP 429"],
    [undefined, 502, "HTTP 502"],
    ["UNSPECIFIED_ERROR", 500, "HTTP 500"],
])(
    "rejects for a later try on %s (HTTP %d), without a word of it",
    async (code, status, reason) => {
        const { fcm, problems, send } = await start();
        fcm.respond = ({ token }) => (token === "token-a" ? fcmError(status, code) : undefined);

        const error = await send([phone("a"), phone("b")]).catch((thrown: unknown) => thrown);

        expect(error).toEqual(new Error(`FCM didn't take the push (${reason})`));
        expect(problems).toEqual([{ reason }]);
        expect(fcm.sends()).toHaveLength(2);
    }
);

it("rejects when there is no connection, an answer that isn't JSON, or a redirect", async () => {
    const { fcm, problems, send } = await start();
    fcm.respond = () => "hang up";
    await expect(send()).rejects.toThrow("FCM didn't take the push (UNREACHABLE)");

    fcm.respond = () => ({ status: 502, body: `<html>${FCM_SECRET}</html>` });
    await expect(send()).rejects.toThrow("FCM didn't take the push (HTTP 502)");
    expect(problems).toEqual([{ reason: "UNREACHABLE" }, { reason: "HTTP 502" }]);

    // The stub takes what is sent there.
    fcm.respond = () => ({ status: 307, headers: { location: "/elsewhere" }, body: "" });
    await expect(send()).rejects.toThrow("FCM didn't take the push (UNREACHABLE)");
    expect(fcm.sends()).toHaveLength(3);
});

it("ends its requests when the dispatcher stops waiting", async () => {
    const { fcm, problems, send } = await start();
    const { promise, resolve } = Promise.withResolvers<void>();
    fcm.respond = async () => {
        resolve();
        return new Promise(() => {});
    };
    const abort = new AbortController();

    const sending = send([phone("a")], attack, abort.signal);
    await promise;
    abort.abort(new Error("too slow"));

    await expect(sending).rejects.toThrow("FCM didn't take the push (TIMEOUT)");
    expect(problems).toEqual([{ reason: "TIMEOUT" }]);
});

it("signs in once for all sends at once, for messaging alone, and again before the end", async () => {
    const { fcm, time, send } = await start();

    await Promise.all(Array.from({ length: 20 }, () => send()));
    expect(fcm.signIns()).toHaveLength(1);
    const assertion = new URLSearchParams(fcm.signIns()[0].body).get("assertion") ?? "";
    expect(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString())).toMatchObject({
        scope: "https://www.googleapis.com/auth/firebase.messaging",
    });

    time.now = addSeconds(START, 3600 - 31);
    await send();
    expect(fcm.signIns()).toHaveLength(1);
    time.now = addSeconds(START, 3600 - 30);
    await send();
    expect(fcm.signIns()).toHaveLength(2);
    expect(fcm.sends().at(-1)?.authorization).toBe("Bearer access-2");
});

it("doesn't use an access token again that FCM refused", async () => {
    const { fcm, send } = await start();
    fcm.respond = (_message, { authorization }) =>
        authorization === "Bearer access-1" ? fcmError(401) : undefined;

    await expect(send()).rejects.toThrow("HTTP 401");
    await expect(send()).resolves.toEqual({ deadTokens: [] });
    expect(fcm.sends().map(({ authorization }) => authorization)).toEqual([
        "Bearer access-1",
        "Bearer access-2",
    ]);
});

it("rejects while Google refuses the sign-in, and asks again with the next push", async () => {
    const { fcm, problems, send } = await start();
    fcm.signIn = () => ({ status: 400, body: { error: FCM_SECRET } });

    await expect(send()).rejects.toThrow(
        "FCM didn't take the push (FCM token exchange failed (HTTP 400))"
    );
    expect(problems).toEqual([{ reason: "FCM token exchange failed (HTTP 400)" }]);
    expect(fcm.sends()).toEqual([]);

    fcm.signIn = undefined;
    await expect(send()).resolves.toEqual({ deadTokens: [] });
});

it.each([
    ["seconds", 503, "UNAVAILABLE", "120", 120],
    ["a date", 503, "UNAVAILABLE", "Thu, 01 Jan 2026 00:02:00 GMT", 120],
    ["nothing, with a 429", 429, undefined, undefined, 60],
    ["a year", 429, undefined, "31536000", 3600],
    ["the project's quota", 429, "QUOTA_EXCEEDED", undefined, 60],
    ["the project's quota, with a time", 429, "QUOTA_EXCEEDED", "120", 120],
])(
    "sends nothing for as long as FCM asks: %s",
    async (_name, status, code, retryAfter, seconds) => {
        const { fcm, time, problems, send } = await start();
        fcm.respond = () => fcmError(status, code, retryAfter ? { "retry-after": retryAfter } : {});
        await expect(send()).rejects.toThrow();
        fcm.respond = () => undefined;

        time.now = addSeconds(START, seconds - 1);
        await expect(send([phone("b")])).rejects.toThrow("FCM didn't take the push (paused)");
        expect(fcm.sends()).toHaveLength(1);
        expect(problems).toHaveLength(1);

        time.now = addSeconds(START, seconds);
        await expect(send([phone("b")])).resolves.toEqual({ deadTokens: [] });
    }
);

it("goes on once a clock that was ahead during the pause is right again", async () => {
    const { fcm, time, send } = await start();
    time.now = addSeconds(START, DAY);
    fcm.respond = () => fcmError(503, "UNAVAILABLE", { "retry-after": "60" });
    await expect(send()).rejects.toThrow();
    fcm.respond = () => undefined;

    time.now = START;
    await expect(send()).resolves.toEqual({ deadTokens: [] });
});

it("keeps to the longer of two pauses, whichever comes last", () => {
    const time = { now: START };
    const pauses = new SendPauses({ now: () => time.now });
    pauses.pauseAll(120_000);
    pauses.pauseAll(60_000);

    time.now = addSeconds(START, 119);
    expect(pauses.isAllPaused()).toBe(true);
    time.now = addSeconds(START, 120);
    expect(pauses.isAllPaused()).toBe(false);
});

it.each([
    ["Android", quotaError("Device quota exceeded.")],
    ["an iPhone", quotaError("Too many requests to APNs for this device token.")],
    ["the violation", quotaError("Resource exhausted.", "Device quota exceeded.")],
])("holds up only the device whose own quota is used up, by %s", async (_name, refusal) => {
    const { fcm, time, send } = await start();
    fcm.respond = () => refusal;
    await expect(send([phone("busy")])).rejects.toThrow("QUOTA_EXCEEDED");
    fcm.respond = () => undefined;

    await expect(send([phone("other")])).resolves.toEqual({ deadTokens: [] });
    await expect(send([phone("tablet"), phone("busy")])).resolves.toEqual({ deadTokens: [] });
    expect(fcm.messages().map(({ token }) => token)).toEqual([
        "token-busy",
        "token-other",
        "token-tablet",
    ]);

    // With no other device to take it, the push is tried again until the pause is over.
    time.now = addSeconds(START, 59);
    await expect(send([phone("busy")])).rejects.toThrow("QUOTA_EXCEEDED");
    expect(fcm.sends()).toHaveLength(3);
    time.now = addSeconds(START, 60);
    await expect(send([phone("busy")])).resolves.toEqual({ deadTokens: [] });
    expect(fcm.sends()).toHaveLength(4);
});

it("reaches the other devices once in the very send that uses up the quota of one", async () => {
    const { fcm, problems, send } = await start();
    fcm.respond = ({ token }) =>
        token === "token-busy" ? quotaError("Device quota exceeded.") : undefined;

    await expect(send([phone("tablet"), phone("busy")])).resolves.toEqual({ deadTokens: [] });

    expect(problems).toEqual([{ reason: "QUOTA_EXCEEDED" }]);
    expect(fcm.sends()).toHaveLength(2);
});

it("tries again for a busy device beside one whose token has ended", async () => {
    const { fcm, time, send } = await start();
    const gone = fcmError(404, "UNREGISTERED");
    fcm.respond = ({ token }) =>
        token === "token-busy" ? quotaError("Device quota exceeded.") : gone;
    const targets = [phone("busy"), phone("gone")];
    await expect(send(targets)).rejects.toThrow("QUOTA_EXCEEDED");
    fcm.respond = ({ token }) => (token === "token-gone" ? gone : undefined);

    time.now = addSeconds(START, 60);
    await expect(send(targets)).resolves.toEqual({ deadTokens: ["token-gone"] });
});

it("tries the whole push again when another device may still get it, busy one or not", async () => {
    const { fcm, send } = await start();
    fcm.respond = ({ token }) =>
        ({
            "token-busy": quotaError("Device quota exceeded."),
            "token-down": fcmError(503, "UNAVAILABLE"),
        })[token];

    await expect(send([phone("busy"), phone("tablet"), phone("down")])).rejects.toThrow(
        "UNAVAILABLE"
    );
});

it("holds up every device when the project's quota is used up", async () => {
    const { fcm, time, send } = await start();
    fcm.respond = () => quotaError("Quota exceeded for quota metric 'Send requests'.");
    await expect(send()).rejects.toThrow("QUOTA_EXCEEDED");
    fcm.respond = () => undefined;

    time.now = addSeconds(START, 59);
    await expect(send([phone("other")])).rejects.toThrow("paused");
    time.now = addSeconds(START, 60);
    await expect(send([phone("other")])).resolves.toEqual({ deadTokens: [] });
});

it("sends no more than its limit at once, and the rest as slots come free", async () => {
    const { fcm, send } = await start();
    const answers: Array<() => void> = [];
    let holding = true;
    fcm.respond = () =>
        holding ? new Promise((resolve) => answers.push(() => resolve({ body: {} }))) : undefined;
    const abort = new AbortController();
    const full = Array.from({ length: MAX_FCM_REQUESTS / 10 }, (_, push) =>
        send(Array.from({ length: 10 }, (_empty, device) => phone(`${push}-${device}`)))
    );
    await vi.waitUntil(() => answers.length === MAX_FCM_REQUESTS, { timeout: 30_000 });

    const givenUp = send([phone("late")], attack, abort.signal);
    const waiting = send([phone("next")]);
    // Signed in already, so both are waiting for a slot by the next turn.
    await setImmediate();
    abort.abort();
    await expect(givenUp).rejects.toThrow("TIMEOUT");
    expect(fcm.sends()).toHaveLength(MAX_FCM_REQUESTS);

    answers.shift()?.();
    await vi.waitUntil(() => fcm.sends().length === MAX_FCM_REQUESTS + 1, { timeout: 30_000 });
    expect(fcm.messages().at(-1)?.token).toBe("token-next");
    holding = false;
    for (const answer of answers) {
        answer();
    }
    await Promise.all([...full, waiting]);
    expect(fcm.sends()).toHaveLength(MAX_FCM_REQUESTS + 1);
});

it("stops the requests that wait once FCM asks for a pause", async () => {
    const { fcm, send } = await start();
    fcm.respond = () => fcmError(503, "UNAVAILABLE", { "retry-after": "60" });
    const targets = Array.from({ length: 3 * MAX_FCM_REQUESTS }, (_, index) => phone(`${index}`));

    await expect(send(targets)).rejects.toThrow("UNAVAILABLE");

    // Only those that were under way with the first, and none that waited.
    expect(fcm.sends().length).toBeLessThan(2 * MAX_FCM_REQUESTS);
});

it("sends to the project of FCM_PROJECT_ID rather than the key's", async () => {
    const { fcm, send } = await start({ projectId: "other-game" });

    await send();

    expect(FCM_PROJECT).not.toBe("other-game");
    expect(fcm.sends()[0].url.pathname).toBe("/v1/projects/other-game/messages:send");
});

it("refuses a key that names no project when FCM_PROJECT_ID doesn't either", async () => {
    const google = await startGoogleStub(() => ({ body: {} }), { client_email: FCM_SENDER });
    onTestFinished(() => google.close());
    const { serviceAccountKeyPath } = google;

    expect(
        () => new FcmNotificationAdapter({ serviceAccountKeyPath }, { now: () => START })
    ).toThrow("FCM_PROJECT_ID must be set, as the service-account key names none");
});

it.each([
    ["the project's number", "123456789012"],
    ["its name", "My Game"],
    ["a pasted secret", "AIzaSyQzvxmarker_x"],
])("refuses a project id that is %s, and says where it stands", async (_name, wrong) => {
    const google = await startGoogleStub(() => ({ body: {} }), {
        client_email: FCM_SENDER,
        project_id: wrong,
    });
    onTestFinished(() => google.close());
    const { serviceAccountKeyPath } = google;
    const create = (projectId?: string) => () =>
        new FcmNotificationAdapter({ serviceAccountKeyPath, projectId }, { now: () => START });
    const rule = 'must be the id of a Firebase project, such as "my-game"';

    expect(create(wrong)).toThrow(new Error(`FCM_PROJECT_ID ${rule}`));
    expect(create()).toThrow(
        new Error(`The project_id in the key of FCM_SERVICE_ACCOUNT_KEY ${rule}`)
    );
    // The key's own isn't used then.
    expect(create("my-game-1a2b3")).not.toThrow();
    expect(create("example.com:my-game")).not.toThrow();
});
