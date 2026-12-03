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
  const started = Date.now();
  const { store } = deps;
  const answerCoverage = deps.answerCoverage ?? answerCoverageQuestion;
  const persistRun = deps.persistRun ?? persistCoverageAgentRun;
  const contextTurns = deps.contextTurns ?? WHATSAPP_CONTEXT_TURNS;

  // 1. Idempotent dedupe on message_id
  const existing = await store.findInboundMessage(payload.message_id);
  if (existing) {
    return { reply: existing.replyText ?? "" };
  }

  // 2. Ensure thread exists for phone (`from`)
  const thread = await store.upsertThread(payload.from);

  // 3. Persist inbound message (race-safe dedupe on unique violation)
  const inserted = await store.insertUserMessage({
    threadId: thread.id,
    messageId: payload.message_id,
    text: payload.text,
    providerTimestamp: payload.timestamp,
  });

  if (inserted.duplicate) {
    const deduped = await store.findInboundMessage(payload.message_id);
    return { reply: deduped?.replyText ?? "" };
  }

  // 4. Human handoff active -> store inbound only, return empty reply
  if (thread.human_handoff) {
    return { reply: "" };
  }

  // 5. Explicit user request for an advisor -> enable human handoff
  if (isHandoffRequest(payload.text)) {
    await store.setThreadHandoff(thread.id, true);
    const reply = WHATSAPP_HANDOFF_CONFIRMATION;
    await store.insertAssistantMessage({
      threadId: thread.id,
      replyToMessageId: payload.message_id,
      text: reply,
    });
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
        durationMs: Date.now() - started,
      }),
    );
    return { reply };
  }

  // 6. Load last N turns of user history for slot memory
  const priorTexts = await store.getRecentUserMessages(
    thread.id,
    contextTurns,
    payload.message_id,
  );
  const history: CoverageQaTurn[] = priorTexts.map((question) => ({ question }));
  const slots = mergeQuestionSlots(history, payload.text);

  // 7. Resolve active published plan version and run coverage agent
  const planVersionId = await store.resolveActivePlanVersion({
    preferredPlanVersionId: thread.last_plan_version_id,
    text: payload.text,
  });

  let answer: CoverageAgentAnswer | null = null;
  if (planVersionId) {
    answer = await answerCoverage({
      planVersionId,
      question: payload.text,
      history,
      requestId,
    });
    if (answer && planVersionId !== thread.last_plan_version_id) {
      await store.setThreadPlanVersion(thread.id, planVersionId);
    }
  }

  // 8. Format WhatsApp-friendly Spanish plain text with strict abstain guard
  const reply = formatWhatsAppReply(answer, slots);

  // If answerCoverage did not run or returned null, still log the run to coverage_agent_runs
  if (!answer) {
    await persistRun(
      {
        question: payload.text,
        history,
        requestId,
        planVersionId: planVersionId ?? undefined,
      },
      buildSyntheticRunAnswer({
        requestId,
        answer: reply,
        abstained: true,
        status: "abstained",
        eventType: "whatsapp_no_plan_context",
        eventMessage: "No se encontró versión de plan publicada para responder",
        durationMs: Date.now() - started,
      }),
    );
  }

  // 9. Persist assistant reply
  await store.insertAssistantMessage({
    threadId: thread.id,
    replyToMessageId: payload.message_id,
    text: reply,
  });

  return { reply };
}
