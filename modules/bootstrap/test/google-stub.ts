import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

export type StubRequest = {
    method: string | undefined;
    url: URL;
    authorization: string | undefined;
    headers: IncomingHttpHeaders;
    body: string;
};

/** "hang up" ends the connection without an answer. */
export type StubResponse =
    | { status?: number; headers?: Record<string, string>; body: unknown }
    | "hang up";

/** A Google on this machine, and the key file of a service account it knows. */
export async function startGoogleStub(
    respond: (request: StubRequest) => StubResponse | Promise<StubResponse>,
    key: { client_email: string; project_id?: string }
) {
    const directory = await mkdtemp(join(tmpdir(), "google-stub-"));
    const serviceAccountKeyPath = join(directory, "service-account.json");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(
        serviceAccountKeyPath,
        JSON.stringify({
            type: "service_account",
            private_key_id: "test-key",
            private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
            ...key,
        }),
        { mode: 0o600 }
    );

    const requests: Array<StubRequest> = [];
    const server = createServer((request, response) => {
        void text(request)
            .then(async (body) => {
                const entry = {
                    method: request.method,
                    url: new URL(request.url ?? "/", origin),
                    authorization: request.headers.authorization,
                    headers: request.headers,
                    body,
                };
                requests.push(entry);
                const reply = await respond(entry);
                if (reply === "hang up") {
                    response.destroy();
                    return;
                }
                response.writeHead(reply.status ?? 200, {
                    "content-type": "application/json",
                    ...reply.headers,
                });
                response.end(
                    typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)
                );
            })
            .catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        throw new Error("the Google stub did not listen on a TCP port");
    }
    const origin = `http://127.0.0.1:${address.port}`;

    return {
        origin,
        tokenUrl: `${origin}/token`,
        serviceAccountKeyPath,
        publicKey,
        requests,
        async close() {
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            await closed;
            await rm(directory, { recursive: true, force: true });
        },
    };
}
