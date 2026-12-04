import { createAdminClient } from "@/lib/supabase/admin";

export const WHATSAPP_CONTEXT_TURNS = 10;

export interface WhatsAppThread {
  id: string;
  phone: string;
  human_handoff: boolean;
  last_plan_version_id: string | null;
}

export interface InboundMessageLookup {
  threadId: string;
  createdAt: string;
  claimedAt: string;
  replyText: string | null;
}

export interface InsertUserMessageInput {
  threadId: string;
  messageId: string;
  text: string;
  providerTimestamp: string;
}

export interface InsertWriteResult {
  inserted: boolean;
  duplicate: boolean;
}

export interface ClaimStaleInboundInput {
  messageId: string;
  previousClaimedAt: string;
  newClaimedAt: string;
}

export interface PlanMatchOption {
  planVersionId: string;
  planName: string;
  insurerName: string | null;
}

export type PlanResolution =
  | { status: "matched"; planVersionId: string }
  | { status: "ambiguous"; options: PlanMatchOption[] }
  | { status: "none"; availablePlans: PlanMatchOption[] };

export interface WhatsAppStore {
  findInboundMessage(messageId: string): Promise<InboundMessageLookup | null>;
  upsertThread(phone: string): Promise<WhatsAppThread>;
  setThreadHandoff(threadId: string, humanHandoff: boolean): Promise<void>;
  setThreadPlanVersion(threadId: string, planVersionId: string): Promise<void>;
  insertUserMessage(input: InsertUserMessageInput): Promise<InsertWriteResult>;
  claimStaleInboundMessage(input: ClaimStaleInboundInput): Promise<boolean>;
  deleteUserMessage(messageId: string): Promise<void>;
  insertAssistantMessage(input: {
    threadId: string;
    replyToMessageId: string;
    text: string;
  }): Promise<InsertWriteResult>;
  getRecentUserMessages(
    threadId: string,
    limit: number,
    excludeMessageId?: string,
  ): Promise<string[]>;
  resolveActivePlanVersion(input: {
    preferredPlanVersionId: string | null;
    text: string;
  }): Promise<PlanResolution>;
}

export interface PlanVersionCandidate {
  id: string;
  is_demo: boolean;
  plan:
    | {
        id: string;
        name: string;
        is_demo?: boolean;
        insurer:
          | { name: string; is_demo?: boolean }
          | Array<{ name: string; is_demo?: boolean }>
          | null;
      }
    | Array<{
        id: string;
        name: string;
        is_demo?: boolean;
        insurer:
          | { name: string; is_demo?: boolean }
          | Array<{ name: string; is_demo?: boolean }>
          | null;
      }>
    | null;
}

interface NormalizedPlanCandidate {
  planVersionId: string;
  planId: string;
  planName: string;
  insurerName: string | null;
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

function extractNonDemoCandidates(
  candidates: PlanVersionCandidate[],
): NormalizedPlanCandidate[] {
  const seenPlanIds = new Set<string>();
  const result: NormalizedPlanCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.is_demo) continue;
    const plan = Array.isArray(candidate.plan)
      ? candidate.plan[0]
      : candidate.plan;
    if (!plan || plan.is_demo) continue;

    const insurer = Array.isArray(plan.insurer)
      ? plan.insurer[0]
      : plan.insurer;
    if (insurer?.is_demo) continue;

    if (seenPlanIds.has(plan.id)) continue;
    seenPlanIds.add(plan.id);

    result.push({
      planVersionId: candidate.id,
      planId: plan.id,
      planName: plan.name,
      insurerName: insurer?.name ?? null,
    });
  }

  return result;
}

function toPlanOption(candidate: NormalizedPlanCandidate): PlanMatchOption {
  return {
    planVersionId: candidate.planVersionId,
    planName: candidate.planName,
    insurerName: candidate.insurerName,
  };
}

function matchesLabel(normalizedText: string, label: string | null): boolean {
  if (!label) return false;
  const normalizedLabel = normalizeMatchText(label).trim();
  return normalizedLabel.length >= 4 && normalizedText.includes(normalizedLabel);
}

/**
 * Resolves a single published non-demo plan version from user text and optional
 * thread memory. Never falls back to an arbitrary plan and never picks a single
 * plan arbitrarily when multiple plans match an insurer or plan name.
 */
export function resolvePlanSelection(
  rawCandidates: PlanVersionCandidate[],
  input: { preferredPlanVersionId: string | null; text: string },
): PlanResolution {
  const candidates = extractNonDemoCandidates(rawCandidates);
  if (candidates.length === 0) {
    return { status: "none", availablePlans: [] };
  }

  const normalizedText = normalizeMatchText(input.text);

  const planNameMatches = candidates.filter((c) =>
    matchesLabel(normalizedText, c.planName),
  );
  if (planNameMatches.length === 1) {
    return { status: "matched", planVersionId: planNameMatches[0].planVersionId };
  }
  if (planNameMatches.length > 1) {
    const disambiguated = planNameMatches.filter((c) =>
      matchesLabel(normalizedText, c.insurerName),
    );
    if (disambiguated.length === 1) {
      return {
        status: "matched",
        planVersionId: disambiguated[0].planVersionId,
      };
    }
    return {
      status: "ambiguous",
      options: (disambiguated.length > 0 ? disambiguated : planNameMatches).map(
        toPlanOption,
      ),
    };
  }

  const insurerMatches = candidates.filter((c) =>
    matchesLabel(normalizedText, c.insurerName),
  );
  if (insurerMatches.length === 1) {
    return { status: "matched", planVersionId: insurerMatches[0].planVersionId };
  }
  if (insurerMatches.length > 1) {
    return {
      status: "ambiguous",
      options: insurerMatches.map(toPlanOption),
    };
  }

  if (
    input.preferredPlanVersionId &&
    candidates.some((c) => c.planVersionId === input.preferredPlanVersionId)
  ) {
    return { status: "matched", planVersionId: input.preferredPlanVersionId };
  }

  return {
    status: "none",
    availablePlans: candidates.map(toPlanOption),
  };
}

export function createSupabaseWhatsAppStore(): WhatsAppStore | null {
  const supabase = createAdminClient();
  if (!supabase) return null;

  return {
    async findInboundMessage(messageId: string) {
      const { data: inbound, error } = await supabase
        .from("whatsapp_messages")
        .select("thread_id, created_at, claimed_at")
        .eq("message_id", messageId)
        .maybeSingle();

      if (error) {
        throw new Error(`whatsapp_messages lookup failed: ${error.message}`);
      }
      if (!inbound) return null;

      const { data: reply, error: replyError } = await supabase
        .from("whatsapp_messages")
        .select("text")
        .eq("reply_to_message_id", messageId)
        .eq("role", "assistant")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (replyError) {
        throw new Error(
          `whatsapp_messages reply lookup failed: ${replyError.message}`,
        );
      }

      return {
        threadId: inbound.thread_id as string,
        createdAt: inbound.created_at as string,
        claimedAt: inbound.claimed_at as string,
        replyText: reply ? (reply.text as string) : null,
      };
    },

    async upsertThread(phone: string) {
      const now = new Date().toISOString();
      const { data, error } = await supabase
        .from("whatsapp_threads")
        .upsert({ phone, updated_at: now }, { onConflict: "phone" })
        .select("id, phone, human_handoff, last_plan_version_id")
        .single();

      if (error || !data) {
        throw new Error(
          `whatsapp_threads upsert failed: ${error?.message ?? "no row returned"}`,
        );
      }

      return {
        id: data.id as string,
        phone: data.phone as string,
        human_handoff: Boolean(data.human_handoff),
        last_plan_version_id: (data.last_plan_version_id as string | null) ?? null,
      };
    },

    async setThreadHandoff(threadId: string, humanHandoff: boolean) {
      const { error } = await supabase
        .from("whatsapp_threads")
        .update({
          human_handoff: humanHandoff,
          updated_at: new Date().toISOString(),
        })
        .eq("id", threadId);

      if (error) {
        throw new Error(`whatsapp_threads handoff update failed: ${error.message}`);
      }
    },

    async setThreadPlanVersion(threadId: string, planVersionId: string) {
      const { error } = await supabase
        .from("whatsapp_threads")
        .update({
          last_plan_version_id: planVersionId,
          updated_at: new Date().toISOString(),
        })
        .eq("id", threadId);

      if (error) {
        throw new Error(
          `whatsapp_threads plan_version update failed: ${error.message}`,
        );
      }
    },

    async insertUserMessage(input: InsertUserMessageInput) {
      const { error } = await supabase.from("whatsapp_messages").insert({
        thread_id: input.threadId,
        role: "user",
        text: input.text,
        message_id: input.messageId,
        provider_timestamp: input.providerTimestamp,
      });

      if (error) {
        if (error.code === "23505") {
          return { inserted: false, duplicate: true };
        }
        throw new Error(`whatsapp_messages user insert failed: ${error.message}`);
      }

      return { inserted: true, duplicate: false };
    },

    async claimStaleInboundMessage(input: ClaimStaleInboundInput) {
      const { data, error } = await supabase
        .from("whatsapp_messages")
        .update({ claimed_at: input.newClaimedAt })
        .eq("message_id", input.messageId)
        .eq("claimed_at", input.previousClaimedAt)
        .select("id");

      if (error) {
        throw new Error(`whatsapp_messages claim failed: ${error.message}`);
      }

      return Array.isArray(data) && data.length > 0;
    },

    async deleteUserMessage(messageId: string) {
      const { error } = await supabase
        .from("whatsapp_messages")
        .delete()
        .eq("message_id", messageId);

      if (error) {
        throw new Error(`whatsapp_messages delete failed: ${error.message}`);
      }
    },

    async insertAssistantMessage(input: {
      threadId: string;
      replyToMessageId: string;
      text: string;
    }) {
      const { error } = await supabase.from("whatsapp_messages").insert({
        thread_id: input.threadId,
        role: "assistant",
        text: input.text,
        reply_to_message_id: input.replyToMessageId,
      });

      if (error) {
        if (error.code === "23505") {
          return { inserted: false, duplicate: true };
        }
        throw new Error(
          `whatsapp_messages assistant insert failed: ${error.message}`,
        );
      }

      return { inserted: true, duplicate: false };
    },

    async getRecentUserMessages(
      threadId: string,
      limit: number,
      excludeMessageId?: string,
    ) {
      let query = supabase
        .from("whatsapp_messages")
        .select("text, message_id")
        .eq("thread_id", threadId)
        .eq("role", "user")
        .order("created_at", { ascending: false })
        .limit(limit + 1);

      if (excludeMessageId) {
        query = query.neq("message_id", excludeMessageId);
      }

      const { data, error } = await query;
      if (error) {
        throw new Error(
          `whatsapp_messages history query failed: ${error.message}`,
        );
      }

      return (data ?? [])
        .slice(0, limit)
        .reverse()
        .map((row) => row.text as string);
    },

    async resolveActivePlanVersion({ preferredPlanVersionId, text }) {
      const { data, error } = await supabase
        .from("plan_versions")
        .select(
          "id, is_demo, plan:plans(id, name, is_demo, insurer:insurers(name, is_demo))",
        )
        .eq("status", "published")
        .eq("is_demo", false)
        .order("version_number", { ascending: false })
        .limit(100);

      if (error || !data || data.length === 0) {
        return { status: "none", availablePlans: [] };
      }

      return resolvePlanSelection(data as unknown as PlanVersionCandidate[], {
        preferredPlanVersionId,
        text,
      });
    },
  };
}
