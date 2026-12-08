import { NextResponse } from "next/server";
import { generateRequestId, REQUEST_ID_HEADER } from "@/lib/api/response";
import { createLogger } from "@/lib/logging/logger";
import {
  handleWhatsAppMessage,
  WhatsAppMessageInFlightError,
} from "@/lib/whatsapp/agent";
import { verifyWhatsAppBearerAuth } from "@/lib/whatsapp/auth";
import { whatsAppAgentRequestSchema } from "@/lib/whatsapp/schema";
import { createSupabaseWhatsAppStore } from "@/lib/whatsapp/store";

const logger = createLogger("api.whatsapp.agent");

// The coverage agent runs several tool calls before replying; Make waits up to 90 s.
export const maxDuration = 60;

export async function POST(request: Request): Promise<NextResponse> {
  const requestId =
    request.headers.get(REQUEST_ID_HEADER) ?? generateRequestId();

  const auth = verifyWhatsAppBearerAuth(request);
  if (!auth.ok) {
    if (auth.status === 500) {
      logger.error(
        "WhatsApp agent auth env not configured",
        undefined,
        requestId,
      );
    }
    return NextResponse.json(
      { error: { code: auth.code, message: auth.message } },
      { status: auth.status, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: "invalid_json", message: "Cuerpo JSON inválido" } },
      { status: 400, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
  }

  const parsed = whatsAppAgentRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "validation_error",
          message: "Parámetros inválidos",
          details: parsed.error.flatten(),
        },
      },
      { status: 400, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
  }

  const store = createSupabaseWhatsAppStore();
  if (!store) {
    logger.error(
      "Supabase service-role client unavailable for WhatsApp agent",
      undefined,
      requestId,
    );
    return NextResponse.json(
      {
        error: {
          code: "service_unavailable",
          message: "Persistencia no configurada",
        },
      },
      { status: 500, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
  }

  try {
    const response = await handleWhatsAppMessage(parsed.data, requestId, {
      store,
    });
    return NextResponse.json(response, {
      status: 200,
      headers: { [REQUEST_ID_HEADER]: requestId },
    });
  } catch (err) {
    if (err instanceof WhatsAppMessageInFlightError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 409, headers: { [REQUEST_ID_HEADER]: requestId } },
      );
    }
    logger.error(
      "WhatsApp agent handler error",
      { error: err instanceof Error ? err.message : "unknown" },
      requestId,
    );
    return NextResponse.json(
      {
        error: {
          code: "internal_error",
          message: "Error interno del servidor",
        },
      },
      { status: 500, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
  }
}
