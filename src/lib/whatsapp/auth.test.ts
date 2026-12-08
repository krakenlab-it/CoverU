import { describe, expect, it } from "vitest";
import {
  constantTimeEqual,
  verifyWhatsAppBearerAuth,
} from "@/lib/whatsapp/auth";

function makeRequest(authHeader?: string): Request {
  const headers = new Headers();
  if (authHeader !== undefined) {
    headers.set("authorization", authHeader);
  }
  return new Request("https://coveru.ec/api/whatsapp/agent", {
    method: "POST",
    headers,
  });
}

describe("verifyWhatsAppBearerAuth", () => {
  it("denies with 500 when COVERU_API_KEY is unset or blank", () => {
    const unset = verifyWhatsAppBearerAuth(makeRequest("Bearer secret"), undefined);
    expect(unset.ok).toBe(false);
    if (!unset.ok) {
      expect(unset.status).toBe(500);
      expect(unset.message).not.toContain("secret");
    }

    const blank = verifyWhatsAppBearerAuth(makeRequest("Bearer secret"), "   ");
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.status).toBe(500);
    }
  });

  it("returns 401 when Authorization header is missing", () => {
    const res = verifyWhatsAppBearerAuth(makeRequest(), "expected-key-123");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(401);
      expect(res.message).not.toContain("expected-key-123");
    }
  });

  it("returns 401 when Authorization header is not Bearer", () => {
    const res = verifyWhatsAppBearerAuth(
      makeRequest("Basic dXNlcjpwYXNz"),
      "expected-key-123",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(401);
    }
  });

  it("returns 401 when Bearer token is wrong (same or different length)", () => {
    const wrongShort = verifyWhatsAppBearerAuth(
      makeRequest("Bearer wrong"),
      "expected-key-123",
    );
    expect(wrongShort.ok).toBe(false);
    if (!wrongShort.ok) {
      expect(wrongShort.status).toBe(401);
      expect(wrongShort.message).not.toContain("wrong");
      expect(wrongShort.message).not.toContain("expected-key-123");
    }

    const wrongSameLen = verifyWhatsAppBearerAuth(
      makeRequest("Bearer expected-key-999"),
      "expected-key-123",
    );
    expect(wrongSameLen.ok).toBe(false);
    if (!wrongSameLen.ok) {
      expect(wrongSameLen.status).toBe(401);
    }
  });

  it("returns ok when Bearer token matches COVERU_API_KEY", () => {
    const res = verifyWhatsAppBearerAuth(
      makeRequest("Bearer expected-key-123"),
      "expected-key-123",
    );
    expect(res).toEqual({ ok: true });
  });

  it("handles constant-time equality across differing lengths safely", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "a")).toBe(false);
  });
});
