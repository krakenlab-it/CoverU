import { describe, expect, it, vi } from "vitest";
import { runCoverageHarness } from "@/lib/coverage/agent/harness";
import type {
  CoverageAgentAnswer,
  CoverageQaInput,
} from "@/lib/coverage/agent/types";
import type { AgentContext } from "@/lib/coverage/qa-agent";
import type { Tariff } from "@/lib/types/database";
import { handleWhatsAppMessage } from "@/lib/whatsapp/agent";
import { toWhatsAppPlainText } from "@/lib/whatsapp/format";
import {
  WHATSAPP_CONTEXT_TURNS,
  type WhatsAppStore,
  type WhatsAppThread,
} from "@/lib/whatsapp/store";

interface StoredMessage {
  threadId: string;
  role: "user" | "assistant";
  text: string;
  messageId?: string;
  replyToMessageId?: string;
  providerTimestamp?: string;
}

class InMemoryWhatsAppStore implements WhatsAppStore {
  threads = new Map<string, WhatsAppThread>();
  messages: StoredMessage[] = [];
  activePlanVersionId: string | null = "pv-1";

  async findInboundMessage(messageId: string) {
    const inbound = this.messages.find(
      (m) => m.role === "user" && m.messageId === messageId,
    );
    if (!inbound) return null;
    const reply = [...this.messages]
      .reverse()
      .find(
        (m) => m.role === "assistant" && m.replyToMessageId === messageId,
      );
    return {
      threadId: inbound.threadId,
      replyText: reply?.text ?? null,
    };
  }

  async upsertThread(phone: string) {
    const existing = this.threads.get(phone);
    if (existing) return existing;
    const created: WhatsAppThread = {
      id: `thread-${this.threads.size + 1}`,
      phone,
      human_handoff: false,
      last_plan_version_id: null,
    };
    this.threads.set(phone, created);
    return created;
  }

  async setThreadHandoff(threadId: string, humanHandoff: boolean) {
    for (const thread of this.threads.values()) {
      if (thread.id === threadId) {
        thread.human_handoff = humanHandoff;
      }
    }
  }

  async setThreadPlanVersion(threadId: string, planVersionId: string) {
    for (const thread of this.threads.values()) {
      if (thread.id === threadId) {
        thread.last_plan_version_id = planVersionId;
      }
    }
  }

  async insertUserMessage(input: {
    threadId: string;
    messageId: string;
    text: string;
    providerTimestamp: string;
  }) {
    if (this.messages.some((m) => m.messageId === input.messageId)) {
      return { inserted: false, duplicate: true };
    }
    this.messages.push({
      threadId: input.threadId,
      role: "user",
      text: input.text,
      messageId: input.messageId,
      providerTimestamp: input.providerTimestamp,
    });
    return { inserted: true, duplicate: false };
  }

  async insertAssistantMessage(input: {
    threadId: string;
    replyToMessageId: string;
    text: string;
  }) {
    this.messages.push({
      threadId: input.threadId,
      role: "assistant",
      text: input.text,
      replyToMessageId: input.replyToMessageId,
    });
  }

  async getRecentUserMessages(
    threadId: string,
    limit: number,
    excludeMessageId?: string,
  ) {
    return this.messages
      .filter(
        (m) =>
          m.threadId === threadId &&
          m.role === "user" &&
          m.messageId !== excludeMessageId,
      )
      .slice(-limit)
      .map((m) => m.text);
  }

  async resolveActivePlanVersion() {
    return this.activePlanVersionId;
  }
}

const FIXTURE_TARIFFS: Tariff[] = [
  {
    id: "tariff-m-35-costa",
    plan_id: "plan-1",
    plan_version_id: "pv-1",
    age_min: 18,
    age_max: 64,
    gender: "masculino",
    region: "Costa",
    grupo_asegurado: "titular",
    maternidad: "No",
    monthly_price: 92.5,
    deductible: 750,
    copay_pct: null,
    annual_limit: 100000,
    exclusions: null,
    tax_included: true,
    is_demo: false,
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "tariff-f-30-sierra",
    plan_id: "plan-1",
    plan_version_id: "pv-1",
    age_min: 18,
    age_max: 39,
    gender: "femenino",
    region: "Sierra",
    grupo_asegurado: "titular",
    maternidad: "Si",
    monthly_price: 118,
    deductible: 500,
    copay_pct: null,
    annual_limit: 120000,
    exclusions: null,
    tax_included: true,
    is_demo: false,
    created_at: "2026-01-01T00:00:00Z",
  },
];

function buildContext(tariffs: Tariff[]): AgentContext {
  return {
    planVersion: {
      id: "pv-1",
      plan_id: "plan-1",
      version_number: 1,
      label: "v1",
      status: "published",
      effective_from: null,
      effective_to: null,
      published_at: null,
      changelog: null,
      is_demo: false,
      created_at: "2026-01-01T00:00:00Z",
    },
    plan: {
      id: "plan-1",
      insurer_id: "ins-1",
      name: "Plan Salud Total",
      description: null,
      coverage_summary: null,
      is_demo: false,
      created_at: "2026-01-01T00:00:00Z",
    },
    insurer: {
      id: "ins-1",
      name: "Aseguradora Ecuador",
      slug: "aseguradora-ec",
      logo_url: null,
      is_demo: false,
      created_at: "2026-01-01T00:00:00Z",
    },
    tariffs,
    clauses: [],
    exclusions: [],
    waitingPeriods: [],
    citations: [],
    chunks: [],
  };
}

function createHarnessRunner(ctx: AgentContext) {
  const persistRun = vi.fn<
    (input: CoverageQaInput, answer: CoverageAgentAnswer) => Promise<void>
  >(async () => {});

  const answerCoverage = vi.fn<
    (input: CoverageQaInput) => Promise<CoverageAgentAnswer | null>
  >(async (input) => {
    const answer = await runCoverageHarness({ context: ctx, input });
    await persistRun(input, answer);
    return answer;
  });

  return { answerCoverage, persistRun };
}

describe("WhatsApp agent orchestration", () => {
  it("dedupes repeated message_id and returns stored reply without re-running agent", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const payload = {
      from: "+593991112233",
      message_id: "wamid.dup-1",
      text: "Precio para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    const first = await handleWhatsAppMessage(payload, "req-1", {
      store,
      answerCoverage,
      persistRun,
    });
    const second = await handleWhatsAppMessage(payload, "req-2", {
      store,
      answerCoverage,
      persistRun,
    });

    expect(first.reply).toMatch(/\$92[,.]50/);
    expect(second).toEqual(first);
    expect(answerCoverage).toHaveBeenCalledTimes(1);
    expect(
      store.messages.filter((m) => m.messageId === "wamid.dup-1"),
    ).toHaveLength(1);
  });

  it("stores inbound message and returns empty reply when thread human_handoff is true", async () => {
    const store = new InMemoryWhatsAppStore();
    const thread = await store.upsertThread("+593992223344");
    await store.setThreadHandoff(thread.id, true);

    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593992223344",
        message_id: "wamid.handoff-1",
        text: "Hola, ¿ya revisaron mi caso?",
        timestamp: "2026-12-03T17:05:00.000Z",
      },
      "req-handoff",
      { store, answerCoverage, persistRun },
    );

    expect(res).toEqual({ reply: "" });
    expect(answerCoverage).not.toHaveBeenCalled();
    expect(
      store.messages.some(
        (m) => m.role === "user" && m.messageId === "wamid.handoff-1",
      ),
    ).toBe(true);

    // Repeated message_id on handoff turn still returns empty reply
    const repeated = await handleWhatsAppMessage(
      {
        from: "+593992223344",
        message_id: "wamid.handoff-1",
        text: "Hola, ¿ya revisaron mi caso?",
        timestamp: "2026-12-03T17:05:00.000Z",
      },
      "req-handoff-dup",
      { store, answerCoverage, persistRun },
    );
    expect(repeated).toEqual({ reply: "" });
  });

  it("abstains with zero numbers when no tool data exists and offers advisor", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext([]),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593993334455",
        message_id: "wamid.abstain-1",
        text: "¿Cubre cirugía estética o tratamientos experimentales?",
        timestamp: "2026-12-03T17:10:00.000Z",
      },
      "req-abstain",
      { store, answerCoverage, persistRun },
    );

    expect(res.reply).not.toMatch(/\d/);
    expect(res.reply).not.toContain("$");
    expect(res.reply.toLowerCase()).toContain("hablar con un asesor");
    expect(persistRun).toHaveBeenCalledTimes(1);
  });

  it("abstains and logs run when no published plan version is available", async () => {
    const store = new InMemoryWhatsAppStore();
    store.activePlanVersionId = null;
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext([]),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593993334456",
        message_id: "wamid.noplan-1",
        text: "¿Cubre odontología?",
        timestamp: "2026-12-03T17:12:00.000Z",
      },
      "req-noplan",
      { store, answerCoverage, persistRun },
    );

    expect(res.reply).not.toMatch(/\d/);
    expect(res.reply.toLowerCase()).toContain("hablar con un asesor");
    expect(answerCoverage).not.toHaveBeenCalled();
    expect(persistRun).toHaveBeenCalledTimes(1);
  });

  it("runs scripted multi-turn quote flow asking for missing age/gender/region then quoting tool tariff", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    // Turn 1: asks for quote with no dimensions
    const turn1 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-1",
        text: "Hola, quiero cotizar un seguro",
        timestamp: "2026-12-03T17:20:00.000Z",
      },
      "req-q1",
      { store, answerCoverage, persistRun },
    );
    expect(turn1.reply.toLowerCase()).toContain("edad");
    expect(turn1.reply.toLowerCase()).toContain("género");
    expect(turn1.reply.toLowerCase()).toContain("región");
    expect(turn1.reply).not.toMatch(/\$\d/);

    // Turn 2: provides age and gender, still missing region
    const turn2 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-2",
        text: "Soy hombre de 35 años",
        timestamp: "2026-12-03T17:21:00.000Z",
      },
      "req-q2",
      { store, answerCoverage, persistRun },
    );
    expect(turn2.reply.toLowerCase()).toContain("región");
    expect(turn2.reply).not.toMatch(/\$\d/);

    // Turn 3: provides region -> quotes exact tool price ($92.50)
    const turn3 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-3",
        text: "Costa",
        timestamp: "2026-12-03T17:22:00.000Z",
      },
      "req-q3",
      { store, answerCoverage, persistRun },
    );
    expect(turn3.reply).toMatch(/\$92[,.]50/);
    expect(turn3.reply).not.toContain("|");
  });

  it("answers maternidad question grounded in tariff tool", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593995556677",
        message_id: "wamid.mat-1",
        text: "¿Este plan incluye maternidad para mujer de 30 años en Sierra?",
        timestamp: "2026-12-03T17:30:00.000Z",
      },
      "req-mat",
      { store, answerCoverage, persistRun },
    );

    expect(res.reply.toLowerCase()).toContain("incluye maternidad");
    expect(res.reply).not.toContain("|");
    expect(answerCoverage).toHaveBeenCalledTimes(1);
  });

  it("flips human_handoff when user asks to speak with an advisor and silences subsequent turns", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const turn1 = await handleWhatsAppMessage(
      {
        from: "+593996667788",
        message_id: "wamid.asesor-1",
        text: "Quiero hablar con un asesor por favor",
        timestamp: "2026-12-03T17:40:00.000Z",
      },
      "req-a1",
      { store, answerCoverage, persistRun },
    );

    expect(turn1.reply.toLowerCase()).toContain("asesor");
    expect(store.threads.get("+593996667788")?.human_handoff).toBe(true);
    expect(persistRun).toHaveBeenCalledTimes(1);

    const turn2 = await handleWhatsAppMessage(
      {
        from: "+593996667788",
        message_id: "wamid.asesor-2",
        text: "Sigo esperando",
        timestamp: "2026-12-03T17:41:00.000Z",
      },
      "req-a2",
      { store, answerCoverage, persistRun },
    );

    expect(turn2).toEqual({ reply: "" });
    expect(answerCoverage).not.toHaveBeenCalled();
  });

  it("caps fed context history to the configured WHATSAPP_CONTEXT_TURNS window", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const phone = "+593997778899";
    for (let i = 1; i <= WHATSAPP_CONTEXT_TURNS + 4; i++) {
      await handleWhatsAppMessage(
        {
          from: phone,
          message_id: `wamid.ctx-${i}`,
          text: `Consulta número ${i}`,
          timestamp: `2026-12-03T17:${String(i).padStart(2, "0")}:00.000Z`,
        },
        `req-ctx-${i}`,
        { store, answerCoverage, persistRun },
      );
    }

    const lastCallInput = answerCoverage.mock.calls.at(-1)?.[0];
    expect(lastCallInput?.history?.length).toBe(WHATSAPP_CONTEXT_TURNS);
  });

  it("strips markdown tables and formatting for plain-text WhatsApp replies", () => {
    const raw = [
      "## Resumen",
      "| Plan | Prima |",
      "| --- | --- |",
      "| **Salud** | `$92.50` |",
    ].join("\n");

    const plain = toWhatsAppPlainText(raw);
    expect(plain).not.toContain("|");
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("##");
    expect(plain).not.toContain("`");
    expect(plain).toContain("Salud - $92.50");
  });
});
