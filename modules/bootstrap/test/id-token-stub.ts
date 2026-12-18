import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer, type OutgoingHttpHeaders, type ServerResponse } from "node:http";

/** The game's client ids in the tests, as a server would list them. */
export const GOOGLE_WEB_CLIENT_ID = "1234-web.apps.googleusercontent.com";
export const GOOGLE_ANDROID_CLIENT_ID = "1234-android.apps.googleusercontent.com";
export const APPLE_CLIENT_ID = "com.example.game";

export const GOOGLE_ISSUER = "https://accounts.google.com";
export const APPLE_ISSUER = "https://appleid.apple.com";

/** A key pair of a provider, with the id its tokens name. */
export type SigningKey = { kid: string; privateKey: KeyObject; publicKey: KeyObject };

export function newSigningKey(kid: string, modulusLength = 2048): SigningKey {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength });

    return { kid, privateKey, publicKey };
}

/** The public half as a JWK of a key set. */
export function jwkOf({ kid, publicKey }: SigningKey): Record<string, unknown> {
    return { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
}

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A JWT with this header and these claims, signed with RS256 by `key`. */
export function signToken(
    key: SigningKey,
    claims: Record<string, unknown>,
    header: Record<string, unknown> = {}
): string {
    const input = `${segment({ alg: "RS256", typ: "JWT", kid: key.kid, ...header })}.${segment(claims)}`;
    const signature = sign("RSA-SHA256", Buffer.from(input), key.privateKey);

    return `${input}.${signature.toString("base64url")}`;
}

/** A JWT that says it is HS256, signed with the bytes of `key`'s public key as the secret. */
export function signWithPublicKeyAsSecret(key: SigningKey, claims: Record<string, unknown>) {
    const input = `${segment({ alg: "HS256", typ: "JWT", kid: key.kid })}.${segment(claims)}`;
    const secret = key.publicKey.export({ type: "spki", format: "pem" });
    const signature = createHmac("sha256", secret).update(input).digest("base64url");

    return `${input}.${signature}`;
}

/** A JWT that says it isn't signed at all. */
export function unsignedToken(kid: string, claims: Record<string, unknown>): string {
    return `${segment({ alg: "none", typ: "JWT", kid })}.${segment(claims)}.`;
}

/** What the key server answers; a key set with cache headers by default. */
export type KeysAnswer = {
    status?: number;
    headers?: OutgoingHttpHeaders;
    body?: string;
    /** Never answers, until the server closes. */
    hang?: boolean;
};

/**
 * A provider's key set on a local port, which counts the requests it gets. `hold()` keeps the
 * answers back until `release()`, so a test can have many sign-ins wait for one fetch.
 */
export async function startKeyServer(initialKeys: ReadonlyArray<SigningKey>) {
    let keys = [...initialKeys];
    let answer: (() => KeysAnswer) | null = null;
    let held: Array<() => void> | null = null;
    const hanging = new Set<ServerResponse>();
    const requests: Array<{ path: string }> = [];
    let waiters: Array<() => void> = [];

    const respond = (response: ServerResponse) => {
        const reply = answer?.() ?? {};
        if (reply.hang) {
            hanging.add(response);
            return;
        }
        const body = reply.body ?? JSON.stringify({ keys: keys.map(jwkOf) });
        response.writeHead(reply.status ?? 200, {
            "content-type": "application/json",
            "cache-control": "public, max-age=3600, must-revalidate",
            ...reply.headers,
        });
        response.end(body);
    };
    const server = createServer((request, response) => {
        requests.push({ path: request.url ?? "/" });
        for (const wake of waiters) {
            wake();
        }
        waiters = [];
        if (held) {
            held.push(() => respond(response));
        } else {
            respond(response);
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        throw new Error("the key server did not listen on a TCP port");
    }
    const origin = `http://127.0.0.1:${address.port}`;

    return {
        url: `${origin}/keys`,
        origin,
        requests,
        /** The keys it serves from now on. */
        serve(next: ReadonlyArray<SigningKey>) {
            keys = [...next];
        },
        /** How it answers from now on; null for the key set. */
        answerWith(next: (() => KeysAnswer) | null) {
            answer = next;
        },
        hold() {
            held = [];
        },
        release() {
            const waiting = held ?? [];
            held = null;
            for (const send of waiting) {
                send();
            }
        },
        /** Resolves once it has had `count` requests. */
        async requested(count: number) {
            while (requests.length < count) {
                await new Promise<void>((resolve) => waiters.push(resolve));
            }
        },
        async close() {
            for (const response of hanging) {
                response.destroy();
            }
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

export type KeyServer = Awaited<ReturnType<typeof startKeyServer>>;
