import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

export const serviceAccountEmail = "play-receipts@example.test";
export const packageName = "com.example.game";
export const purchasesPath = `/androidpublisher/v3/applications/${packageName}/purchases`;

type StubRequest = {
    method: string | undefined;
    url: URL;
    authorization: string | undefined;
    body: string;
};

type StubResponse = { status?: number; body: unknown };

export async function startGooglePlayStub(respond: (request: StubRequest) => StubResponse) {
    const directory = await mkdtemp(join(tmpdir(), "google-play-stub-"));
    const serviceAccountKeyPath = join(directory, "service-account.json");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(
        serviceAccountKeyPath,
        JSON.stringify({
            type: "service_account",
            client_email: serviceAccountEmail,
            private_key_id: "test-key",
            private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
        }),
        { mode: 0o600 }
    );

    const requests: Array<StubRequest> = [];
    const server = createServer((request, response) => {
        void text(request)
            .then((body) => {
                const entry = {
                    method: request.method,
                    url: new URL(request.url ?? "/", publisherOrigin),
                    authorization: request.headers.authorization,
                    body,
                };
                requests.push(entry);
                const reply = respond(entry);
                response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
                response.end(JSON.stringify(reply.body));
            })
            .catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        throw new Error("Google Play stub did not listen on a TCP port");
    }
    const publisherOrigin = `http://127.0.0.1:${address.port}`;
    const tokenUrl = `${publisherOrigin}/token`;

    return {
        config: { packageName, serviceAccountKeyPath, endpoints: { publisherOrigin, tokenUrl } },
        publicKey,
        requests,
        async close() {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await rm(directory, { recursive: true, force: true });
        },
    };
}
