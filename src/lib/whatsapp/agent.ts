import { randomUUID } from "node:crypto";
import { answerCoverageQuestion } from "@/lib/coverage/qa-provider";
import { persistCoverageAgentRun } from "@/lib/coverage/agent/persist";
import { getCoverageQaProvider } from "@/lib/coverage/agent/provider";
import { mergeQuestionSlots } from "@/lib/coverage/agent/slot-memory";
import type {
  CoverageAgentAnswer,
  CoverageQaInput,
  CoverageQaTurn,
} from "@/lib/coverage/agent/types";
import {
  formatPlanClarificationPrompt,
  formatWhatsAppReply,
  isHandoffRequest,
  WHATSAPP_HANDOFF_CONFIRMATION,
} from "@/lib/whatsapp/format";
import type {
  WhatsAppAgentRequest,
  WhatsAppAgentResponse,
} from "@/lib/whatsapp/schema";
import {
  WHATSAPP_CONTEXT_TURNS,
  type WhatsAppStore,
} from "@/lib/whatsapp/store";

export const WHATSAPP_IN_FLIGHT_WINDOW_MS = 30_000;

export class WhatsAppMessageInFlightError extends Error {
  readonly status = 409;
  readonly code = "message_in_flight";

  constructor(message = "Mensaje en proceso, intenta nuevamente") {
    super(message);
    this.name = "WhatsAppMessageInFlightError";
  }
}

export interface WhatsAppAgentDeps {
  store: WhatsAppStore;
  answerCoverage?: (
    input: CoverageQaInput,
  ) => Promise<CoverageAgentAnswer | null>;
  persistRun?: (
    input: CoverageQaInput,
    answer: CoverageAgentAnswer,
  ) => Promise<void>;
  contextTurns?: number;
  inFlightWindowMs?: number;
  now?: () => number;
}

function isMessageInFlight(
  claimedAtIso: string,
  nowMs: number,
  windowMs: number,
): boolean {
  const claimedMs = Date.parse(claimedAtIso);
  if (Number.isNaN(claimedMs)) return false;
  return nowMs - claimedMs < windowMs;
}

async function claimOrThrowInFlight(
  store: WhatsAppStore,
  messageId: string,
  previousClaimedAt: string,
  nowMs: number,
): Promise<void> {
  const claimed = await store.claimStaleInboundMessage({
    messageId,
    previousClaimedAt,
    newClaimedAt: new Date(nowMs).toISOString(),
  });
  if (!claimed) {
    throw new WhatsAppMessageInFlightError();
  }
}

async function persistAssistantReplyOrDuplicate(
  store: WhatsAppStore,
  input: { threadId: string; replyToMessageId: string; text: string },
): Promise<string> {
  const inserted = await store.insertAssistantMessage(input);
  if (inserted.duplicate) {
    const existing = await store.findInboundMessage(input.replyToMessageId);
    return existing?.replyText ?? input.text;
  }
  return input.text;
}

function buildSyntheticRunAnswer(args: {
  requestId: string;
  answer: string;
  abstained: boolean;
  status: "completed" | "abstained";
  eventType: string;
  eventMessage: string;
  durationMs: number;
}): CoverageAgentAnswer {
  const provider = getCoverageQaProvider();
  return {
    status: "unknown",
    answer: args.answer,
    citations: [],
    matched_tariff: null,
    abstained: args.abstained,
    policy_wording_controls: false,
    provider,
    run: {
      id: randomUUID(),
      status: args.status,
      events: [
        {
          at: new Date().toISOString(),
          status: args.status,
          type: args.eventType,
          message: args.eventMessage,
        },
      ],
      tools: [],
      duration_ms: args.durationMs,
      context_summary: null,
      intent: null,
      provider,
    },
  };
}

export async function handleWhatsAppMessage(
  payload: WhatsAppAgentRequest,
  requestId: string,
  deps: WhatsAppAgentDeps,
): Promise<WhatsAppAgentResponse> {
  const now = deps.now ?? Date.now;
  const started = now();
  const { store } = deps;
  const answerCoverage = deps.answerCoverage ?? answerCoverageQuestion;
  const persistRun = deps.persistRun ?? persistCoverageAgentRun;
  const contextTurns = deps.contextTurns ?? WHATSAPP_CONTEXT_TURNS;
  const inFlightWindowMs =
    deps.inFlightWindowMs ?? WHATSAPP_IN_FLIGHT_WINDOW_MS;

  // 1. Check whether this message_id was already recorded.
  // Only treat as a completed duplicate when an assistant reply already exists.
  const existing = await store.findInboundMessage(payload.message_id);
  if (existing && existing.replyText !== null) {
    return { reply: existing.replyText };
  }

  // 2. Ensure thread exists for phone (`from`)
  const thread = await store.upsertThread(payload.from);

  // 3. Acquire or conditionally reclaim the inbound message row without touching created_at
  if (existing) {
    if (thread.human_handoff) {
      return { reply: "" };
    }
    const nowMs = now();
    if (isMessageInFlight(existing.claimedAt, nowMs, inFlightWindowMs)) {
      throw new WhatsAppMessageInFlightError();
    }
    await claimOrThrowInFlight(
      store,
      payload.message_id,
      existing.claimedAt,
      nowMs,
    );
  } else {
    const inserted = await store.insertUserMessage({
      threadId: thread.id,
      messageId: payload.message_id,
      text: payload.text,
      providerTimestamp: payload.timestamp,
    });

    if (inserted.duplicate) {
      const deduped = await store.findInboundMessage(payload.message_id);
      if (deduped && deduped.replyText !== null) {
        return { reply: deduped.replyText };
      }
      if (thread.human_handoff) {
        return { reply: "" };
      }
      const nowMs = now();
      if (
        !deduped ||
        isMessageInFlight(deduped.claimedAt, nowMs, inFlightWindowMs)
      ) {
        throw new WhatsAppMessageInFlightError();
      }
      await claimOrThrowInFlight(
        store,
        payload.message_id,
        deduped.claimedAt,
        nowMs,
      );
    }
  }

  // 4. Human handoff active -> inbound message stored, return empty reply
  if (thread.human_handoff) {
    return { reply: "" };
  }

  try {
    // 5. Explicit user request for an advisor -> enable human handoff
    if (isHandoffRequest(payload.text)) {
      await store.setThreadHandoff(thread.id, true);
      const reply = WHATSAPP_HANDOFF_CONFIRMATION;
      await persistRun(
        {
          question: payload.text,
          requestId,
          planVersionId: thread.last_plan_version_id ?? undefined,
        },
        buildSyntheticRunAnswer({
          requestId,
          answer: reply,
          abstained: false,
          status: "completed",
          eventType: "whatsapp_human_handoff",
          eventMessage: "Usuario solicitó hablar con un asesor",
          durationMs: Math.max(0, now() - started),
        }),
      );
      const storedReply = await persistAssistantReplyOrDuplicate(store, {
        threadId: thread.id,
        replyToMessageId: payload.message_id,
        text: reply,
      });
      return { reply: storedReply };
    }

    // 6. Load last N turns of user history for slot memory
    const priorTexts = await store.getRecentUserMessages(
      thread.id,
      contextTurns,
      payload.message_id,
    );
    const history: CoverageQaTurn[] = priorTexts.map((question) => ({
      question,
    }));
    const slots = mergeQuestionSlots(history, payload.text);

    // 7. Resolve active published non-demo plan version (never falls back arbitrarily)
    const resolution = await store.resolveActivePlanVersion({
      preferredPlanVersionId: thread.last_plan_version_id,
      text: payload.text,
    });

    if (resolution.status !== "matched") {
      const reply =
        resolution.status === "ambiguous"
          ? formatPlanClarificationPrompt(resolution.options, "ambiguous")
          : formatPlanClarificationPrompt(resolution.availablePlans, "none");

      await persistRun(
        {
          question: payload.text,
          history,
          requestId,
        },
        buildSyntheticRunAnswer({
          requestId,
          answer: reply,
          abstained: true,
          status: "abstained",
          eventType:
            resolution.status === "ambiguous"
              ? "whatsapp_ambiguous_plan"
              : "whatsapp_no_plan_selected",
          eventMessage:
            resolution.status === "ambiguous"
              ? "Más de un plan publicado coincide con la consulta"
              : "No se especificó un plan publicado para responder",
          durationMs: Math.max(0, now() - started),
        }),
      );

      const storedReply = await persistAssistantReplyOrDuplicate(store, {
        threadId: thread.id,
        replyToMessageId: payload.message_id,
        text: reply,
      });
      return { reply: storedReply };
    }

    const answer = await answerCoverage({
      planVersionId: resolution.planVersionId,
      question: payload.text,
      history,
      requestId,
    });

    if (answer && resolution.planVersionId !== thread.last_plan_version_id) {
      await store.setThreadPlanVersion(thread.id, resolution.planVersionId);
    }

    // 8. Format WhatsApp-friendly Spanish plain text with strict abstain guard
    const reply = formatWhatsAppReply(answer, slots);

    if (!answer) {
      await persistRun(
        {
          question: payload.text,
          history,
          requestId,
          planVersionId: resolution.planVersionId,
        },
        buildSyntheticRunAnswer({
          requestId,
          answer: reply,
          abstained: true,
          status: "abstained",
          eventType: "whatsapp_no_plan_context",
          eventMessage: "No se pudo cargar el contexto del plan publicado",
          durationMs: Math.max(0, now() - started),
        }),
      );
    }

    // 9. Persist assistant reply (unique violation on partial index returns stored duplicate)
    const storedReply = await persistAssistantReplyOrDuplicate(store, {
      threadId: thread.id,
      replyToMessageId: payload.message_id,
      text: reply,
    });

    return { reply: storedReply };
  } catch (err) {
    // Clean up uncommitted inbound message so a subsequent retry can reprocess cleanly
    await store.deleteUserMessage(payload.message_id).catch(() => {});
    throw err;
  }
}
