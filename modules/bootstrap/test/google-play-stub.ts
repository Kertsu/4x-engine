import { startGoogleStub, type StubRequest, type StubResponse } from "./google-stub.js";

export const serviceAccountEmail = "play-receipts@example.test";
export const packageName = "com.example.game";
export const purchasesPath = `/androidpublisher/v3/applications/${packageName}/purchases`;

export async function startGooglePlayStub(respond: (request: StubRequest) => StubResponse) {
    const { origin, tokenUrl, serviceAccountKeyPath, ...stub } = await startGoogleStub(respond, {
        client_email: serviceAccountEmail,
    });

    return {
        ...stub,
        config: {
            packageName,
            serviceAccountKeyPath,
            endpoints: { publisherOrigin: origin, tokenUrl },
        },
    };
}
