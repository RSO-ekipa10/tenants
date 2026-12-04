import { describe, expect, it } from "vitest";
import { buildShareAdmission, unconfiguredShareAdmission } from "../../src/adapters/markets/wiring.js";
import { fakeFetch } from "../support/fake-fetch.js";
import { shareToken } from "../support/fake-markets.js";

const CONFIG = {
  keycloak: { url: "http://identity:8080", realm: "chance", clientId: "tenants", clientSecret: "admin-secret" },
  marketsUrl: "http://markets:8080",
  marketsClient: { clientId: "tenants-markets", clientSecret: "markets-secret" },
};

describe("buildShareAdmission", () => {
  it("logs in with the client of its own, and the admin client's credentials and token go nowhere", async () => {
    const sent: { url: string; body: string; authorization: string | null }[] = [];
    const fetch = fakeFetch(({ url, body, headers }) => {
      sent.push({ url, body, authorization: headers.get("authorization") });
      if (url.endsWith("/token")) return Promise.resolve(Response.json({ access_token: "markets-client-token", expires_in: 300 }));
      return Promise.resolve(Response.json({ decision: "join", linkType: "everyone", tenantId: "00000000-0000-7000-8000-0000000000aa", marketId: "00000000-0000-7000-8000-0000000000bb" }));
    });

    const outcome = await buildShareAdmission(CONFIG, { fetch })?.admit({ token: shareToken(1), userEmail: null, emailVerified: false });

    expect(outcome).toMatchObject({ kind: "answered", decision: "join" });
    expect(sent.map((request) => request.url)).toEqual([
      "http://identity:8080/realms/chance/protocol/openid-connect/token",
      "http://markets:8080/v1/internal/share-links/admission",
    ]);
    expect(new URLSearchParams(sent[0]?.body).get("client_id")).toBe("tenants-markets");
    expect(sent[1]?.authorization).toBe("Bearer markets-client-token");
    expect(JSON.stringify(sent)).not.toContain("admin-secret");
  });

  it("is not built without Keycloak, markets or the client of its own (local runs only)", () => {
    expect(buildShareAdmission({ ...CONFIG, keycloak: null })).toBeNull();
    expect(buildShareAdmission({ ...CONFIG, marketsUrl: null })).toBeNull();
    expect(buildShareAdmission({ ...CONFIG, marketsClient: null })).toBeNull();
  });

  it("is stood in for by an admission that answers every link as unavailable", async () => {
    await expect(unconfiguredShareAdmission.admit({ token: shareToken(2), userEmail: null, emailVerified: false })).resolves.toEqual({
      kind: "unavailable",
      reason: "MARKETS_BASE_URL is not set",
    });
  });
});
