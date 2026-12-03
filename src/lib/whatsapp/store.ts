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
  replyText: string | null;
}

export interface InsertUserMessageInput {
  threadId: string;
  messageId: string;
  text: string;
  providerTimestamp: string;
}

export interface InsertUserMessageResult {
  inserted: boolean;
  duplicate: boolean;
}

export interface WhatsAppStore {
  findInboundMessage(messageId: string): Promise<InboundMessageLookup | null>;
  upsertThread(phone: string): Promise<WhatsAppThread>;
  setThreadHandoff(threadId: string, humanHandoff: boolean): Promise<void>;
  setThreadPlanVersion(threadId: string, planVersionId: string): Promise<void>;
  insertUserMessage(
    input: InsertUserMessageInput,
  ): Promise<InsertUserMessageResult>;
  insertAssistantMessage(input: {
    threadId: string;
    replyToMessageId: string;
    text: string;
  }): Promise<void>;
  getRecentUserMessages(
    threadId: string,
    limit: number,
    excludeMessageId?: string,
  ): Promise<string[]>;
  resolveActivePlanVersion(input: {
    preferredPlanVersionId: string | null;
    text: string;
  }): Promise<string | null>;
}

interface PlanVersionCandidate {
  id: string;
  is_demo: boolean;
  plan:
    | {
        name: string;
        insurer: { name: string } | Array<{ name: string }> | null;
      }
    | Array<{
        name: string;
        insurer: { name: string } | Array<{ name: string }> | null;
      }>
    | null;
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

function extractPlanLabels(candidate: PlanVersionCandidate): string[] {
  const plan = Array.isArray(candidate.plan)
    ? candidate.plan[0]
    : candidate.plan;
  if (!plan) return [];
  const insurer = Array.isArray(plan.insurer) ? plan.insurer[0] : plan.insurer;
  return [plan.name, insurer?.name].filter((v): v is string => Boolean(v));
}

export function createSupabaseWhatsAppStore(): WhatsAppStore | null {
  const supabase = createAdminClient();
  if (!supabase) return null;

  return {
    async findInboundMessage(messageId: string) {
      const { data: inbound, error } = await supabase
        .from("whatsapp_messages")
        .select("thread_id")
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
        replyText: (reply?.text as string | undefined) ?? null,
      };
    },

    async upsertThread(phone: string) {
      const now = new Date().toISOString();
      const { data, error } = await supabase
        .from("whatsapp_threads")
        .upsert(
          { phone, updated_at: now },
          { onConflict: "phone" },
        )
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
        throw new Error(
          `whatsapp_messages assistant insert failed: ${error.message}`,
        );
      }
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
        .select("id, is_demo, plan:plans(name, insurer:insurers(name))")
        .eq("status", "published")
        .order("is_demo", { ascending: true })
        .order("version_number", { ascending: false })
        .limit(50);

      if (error || !data || data.length === 0) {
        return preferredPlanVersionId;
      }

      const candidates = data as unknown as PlanVersionCandidate[];
      const normalizedText = normalizeMatchText(text);

      for (const candidate of candidates) {
        const labels = extractPlanLabels(candidate);
        if (
          labels.some((label) => {
            const norm = normalizeMatchText(label);
            return norm.length >= 4 && normalizedText.includes(norm);
          })
        ) {
          return candidate.id;
        }
      }

      if (
        preferredPlanVersionId &&
        candidates.some((c) => c.id === preferredPlanVersionId)
      ) {
        return preferredPlanVersionId;
      }

      return candidates[0]?.id ?? null;
    },
  };
}
