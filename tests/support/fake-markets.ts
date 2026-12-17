import type { ShareAdmission, ShareAdmissionOutcome, ShareAdmissionRequest, ShareLinkType } from "../../src/usecases/ports.js";
import { admissionErrors } from "./contracts.js";

export interface FakeLink {
  linkType: ShareLinkType;
  tenantId: string;
  marketId: string;
  /** Type "profiles": the addresses on the list, compared without case. */
  emails?: string[];
}

/**
 * markets' admission endpoint as contracts/markets-admission.openapi.yaml has it. It throws on a request or an answer
 * the file does not allow, so tenants and markets cannot drift apart unnoticed.
 */
export class FakeMarkets implements ShareAdmission {
  readonly links = new Map<string, FakeLink>();
  readonly requests: ShareAdmissionRequest[] = [];
  /** Set: every call answers this failure. */
  failWith: Extract<ShareAdmissionOutcome, { kind: "unavailable" | "no_service_token" }> | null = null;

  admit(request: ShareAdmissionRequest): Promise<ShareAdmissionOutcome> {
    this.requests.push(request);
    const wrongRequest = admissionErrors("AdmissionRequest", request);
    if (wrongRequest.length > 0) throw new Error(`Not an admission request: ${wrongRequest.join("; ")}`);
    if (this.failWith !== null) return Promise.resolve(this.failWith);
    const link = this.links.get(request.token);
    if (link === undefined) return Promise.resolve({ kind: "not_found" });
    const answer = { decision: this.decide(link, request), linkType: link.linkType, tenantId: link.tenantId, marketId: link.marketId };
    const wrongAnswer = admissionErrors("AdmissionResponse", answer);
    if (wrongAnswer.length > 0) throw new Error(`Not an admission answer: ${wrongAnswer.join("; ")}`);
    return Promise.resolve({ kind: "answered", ...answer });
  }

  private decide(link: FakeLink, { userEmail, emailVerified }: ShareAdmissionRequest): "join" | "members_only" | "denied" {
    if (link.linkType === "everyone") return "join";
    if (link.linkType === "members") return "members_only";
    const listed = emailVerified && userEmail !== null && (link.emails ?? []).some((email) => email.toLowerCase() === userEmail.toLowerCase());
    return listed ? "join" : "denied";
  }
}

/** A share-link token of the agreed shape (43 base64url characters), one per number. */
export const shareToken = (n: number): string => `share-${String(n).padStart(6, "0")}`.padEnd(43, "x");
