import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsAppMessageInFlightError } from "@/lib/whatsapp/agent";

const handleWhatsAppMessageMock = vi.fn();
const createSupabaseWhatsAppStoreMock = vi.fn();

vi.mock("@/lib/whatsapp/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/whatsapp/agent")>();
  return {
    ...actual,
    handleWhatsAppMessage: (...args: unknown[]) =>
      handleWhatsAppMessageMock(...args),
  };
});

vi.mock("@/lib/whatsapp/store", () => ({
  createSupabaseWhatsAppStore: () => createSupabaseWhatsAppStoreMock(),
}));

import { POST } from "@/app/api/whatsapp/agent/route";

function makeJsonRequest(body: unknown, authHeader?: string): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (authHeader !== undefined) {
    headers.set("authorization", authHeader);
  }
  return new Request("https://coveru.ec/api/whatsapp/agent", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/whatsapp/agent", () => {
  const originalKey = process.env.COVERU_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.COVERU_API_KEY = "test-whatsapp-api-key";
    createSupabaseWhatsAppStoreMock.mockReturnValue({ mocked: true });
    handleWhatsAppMessageMock.mockResolvedValue({
      reply: "La prima mensual es $92.50.",
    });
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.COVERU_API_KEY;
    } else {
      process.env.COVERU_API_KEY = originalKey;
    }
  });

  it("returns 500 when COVERU_API_KEY env var is unset", async () => {
    delete process.env.COVERU_API_KEY;
    const res = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.1",
          text: "Hola",
          timestamp: "2026-12-03T17:00:00Z",
        },
        "Bearer test-whatsapp-api-key",
      ),
    );
    expect(res.status).toBe(500);
    expect(handleWhatsAppMessageMock).not.toHaveBeenCalled();
  });

  it("returns 401 when Authorization header is missing or wrong", async () => {
    const missing = await POST(
      makeJsonRequest({
        from: "+593991234567",
        message_id: "wamid.1",
        text: "Hola",
        timestamp: "2026-12-03T17:00:00Z",
      }),
    );
    expect(missing.status).toBe(401);

    const wrong = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.1",
          text: "Hola",
          timestamp: "2026-12-03T17:00:00Z",
        },
        "Bearer wrong-key",
      ),
    );
    expect(wrong.status).toBe(401);
    expect(handleWhatsAppMessageMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON or invalid body", async () => {
    const badJson = await POST(
      makeJsonRequest("{invalid-json", "Bearer test-whatsapp-api-key"),
    );
    expect(badJson.status).toBe(400);

    const missingFields = await POST(
      makeJsonRequest({ from: "+593991234567" }, "Bearer test-whatsapp-api-key"),
    );
    expect(missingFields.status).toBe(400);

    const badTimestamp = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.badts",
          text: "Hola",
          timestamp: "not-a-timestamp",
        },
        "Bearer test-whatsapp-api-key",
      ),
    );
    expect(badTimestamp.status).toBe(400);
  });

  it("returns 409 when a message_id is already in flight", async () => {
    handleWhatsAppMessageMock.mockRejectedValueOnce(
      new WhatsAppMessageInFlightError(),
    );

    const res = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.inflight",
          text: "Precio Plan Salud Total hombre 35 Costa",
          timestamp: "2026-12-03T17:00:00Z",
        },
        "Bearer test-whatsapp-api-key",
      ),
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("message_in_flight");
  });

  it("returns 200 { reply } on valid request with ISO or unix timestamp", async () => {
    const resIso = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.ok-1",
          text: "Precio Plan Salud Total hombre 35 Costa",
          timestamp: "2026-12-03T17:00:00Z",
        },
        "Bearer test-whatsapp-api-key",
      ),
    );
    expect(resIso.status).toBe(200);
    expect(await resIso.json()).toEqual({
      reply: "La prima mensual es $92.50.",
    });

    const resUnix = await POST(
      makeJsonRequest(
        {
          from: "+593991234567",
          message_id: "wamid.ok-2",
          text: "Precio Plan Salud Total hombre 35 Costa",
          timestamp: "1733245200",
        },
        "Bearer test-whatsapp-api-key",
      ),
    );
    expect(resUnix.status).toBe(200);
    expect(handleWhatsAppMessageMock).toHaveBeenCalledTimes(2);
  });
});
