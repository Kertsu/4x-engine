import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { GoogleServiceAccount } from "../src/google/google-service-account.js";
import { startGoogleStub } from "./google-stub.js";

const MARKER = "Qzvxmarker";
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const pem = (key: ReturnType<typeof generateKeyPairSync>["privateKey"]) =>
    String(key.export({ type: "pkcs8", format: "pem" }));
const options = { variable: "SOME_KEY", scope: "scope", operation: "Sign-in" };

it.each([
    ["is missing", null, "the file is missing or can't be read"],
    ["isn't JSON", `${MARKER} {`, "the file isn't JSON"],
    [
        "is an app's settings",
        { project_info: { project_id: MARKER } },
        "the file is another kind of key or settings",
    ],
    [
        "has no usable private key",
        { client_email: "a@example.test", private_key: MARKER },
        "its private key can't be read",
    ],
    [
        "has a key that isn't RSA",
        {
            client_email: "a@example.test",
            private_key: pem(generateKeyPairSync("ed25519").privateKey),
        },
        "its private key isn't an RSA key",
    ],
])("says why it refuses a key that %s, and nothing of it", async (_name, content, problem) => {
    const directory = await mkdtemp(join(tmpdir(), "service-account-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const keyPath = join(directory, `${MARKER}.json`);
    if (content !== null) {
        const text = typeof content === "string" ? content : JSON.stringify(content);
        await writeFile(keyPath, text);
    }

    const create = () =>
        new GoogleServiceAccount({ ...options, keyPath, tokenUrl: "http://unused" }, clock);

    expect(create).toThrow(
        new Error(`SOME_KEY must point to a valid service-account JSON key: ${problem}`)
    );
});

it("takes a key whose project is blank, as only pushes need one", async () => {
    const google = await startGoogleStub(() => ({ body: {} }), {
        client_email: "a@example.test",
        project_id: "",
    });
    onTestFinished(() => google.close());

    const account = new GoogleServiceAccount(
        { ...options, keyPath: google.serviceAccountKeyPath, tokenUrl: google.tokenUrl },
        clock
    );

    expect(account.projectId).toBeUndefined();
});

it("signs in once for all who ask at once, and again after a failure", async () => {
    let status = 503;
    const google = await startGoogleStub(
        () => ({ status, body: { access_token: "access", expires_in: 3600 } }),
        { client_email: "a@example.test" }
    );
    onTestFinished(() => google.close());
    const account = new GoogleServiceAccount(
        { ...options, keyPath: google.serviceAccountKeyPath, tokenUrl: google.tokenUrl },
        clock
    );
    const askTwice = () => Promise.all([account.getAccessToken(), account.getAccessToken()]);

    await expect(askTwice()).rejects.toThrow("Sign-in failed (HTTP 503)");
    expect(google.requests).toHaveLength(1);
    status = 200;
    await expect(askTwice()).resolves.toEqual(["access", "access"]);
    expect(google.requests).toHaveLength(2);
});
