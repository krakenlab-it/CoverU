import { describe, expect, it, vi } from "vitest";
import { runCoverageHarness } from "@/lib/coverage/agent/harness";
import type {
  CoverageAgentAnswer,
  CoverageQaInput,
} from "@/lib/coverage/agent/types";
import type { AgentContext } from "@/lib/coverage/qa-agent";
import type { Tariff } from "@/lib/types/database";
import {
  handleWhatsAppMessage,
  WHATSAPP_IN_FLIGHT_WINDOW_MS,
  WhatsAppMessageInFlightError,
} from "@/lib/whatsapp/agent";
import { toWhatsAppPlainText } from "@/lib/whatsapp/format";
import {
  resolvePlanSelection,
  WHATSAPP_CONTEXT_TURNS,
  type ClaimStaleInboundInput,
  type PlanVersionCandidate,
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
  claimedAt: string;
  createdAt: string;
}

const DEFAULT_CANDIDATES: PlanVersionCandidate[] = [
  {
    id: "pv-1",
    is_demo: false,
    plan: {
      id: "plan-1",
      name: "Plan Salud Total",
      is_demo: false,
      insurer: { name: "Aseguradora Ecuador", is_demo: false },
    },
  },
];

class InMemoryWhatsAppStore implements WhatsAppStore {
  threads = new Map<string, WhatsAppThread>();
  messages: StoredMessage[] = [];
  candidates: PlanVersionCandidate[] = DEFAULT_CANDIDATES;
  clockMs = Date.parse("2026-12-03T17:00:00.000Z");

  nowIso(): string {
    return new Date(this.clockMs).toISOString();
  }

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
      createdAt: inbound.createdAt,
      claimedAt: inbound.claimedAt,
      replyText: reply ? reply.text : null,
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
    const now = this.nowIso();
    this.messages.push({
      threadId: input.threadId,
      role: "user",
      text: input.text,
      messageId: input.messageId,
      providerTimestamp: input.providerTimestamp,
      claimedAt: now,
      createdAt: now,
    });
    return { inserted: true, duplicate: false };
  }

  async claimStaleInboundMessage(input: ClaimStaleInboundInput) {
    const target = this.messages.find(
      (m) => m.role === "user" && m.messageId === input.messageId,
    );
    if (!target || target.claimedAt !== input.previousClaimedAt) {
      return false;
    }
    // Atomic CAS on claimedAt only — never mutates createdAt
    target.claimedAt = input.newClaimedAt;
    return true;
  }

  async deleteUserMessage(messageId: string) {
    this.messages = this.messages.filter(
      (m) => !(m.role === "user" && m.messageId === messageId),
    );
  }

  async insertAssistantMessage(input: {
    threadId: string;
    replyToMessageId: string;
    text: string;
  }) {
    if (
      this.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.replyToMessageId === input.replyToMessageId,
      )
    ) {
      return { inserted: false, duplicate: true };
    }
    const now = this.nowIso();
    this.messages.push({
      threadId: input.threadId,
      role: "assistant",
      text: input.text,
      replyToMessageId: input.replyToMessageId,
      claimedAt: now,
      createdAt: now,
    });
    return { inserted: true, duplicate: false };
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
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .slice(-limit)
      .map((m) => m.text);
  }

  async resolveActivePlanVersion(input: {
    preferredPlanVersionId: string | null;
    text: string;
  }) {
    return resolvePlanSelection(this.candidates, input);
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
  it("returns stored reply without re-running agent when duplicate message_id already has an assistant reply", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const payload = {
      from: "+593991112233",
      message_id: "wamid.dup-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    const first = await handleWhatsAppMessage(payload, "req-1", {
      store,
      answerCoverage,
      persistRun,
      now: () => store.clockMs,
    });
    const second = await handleWhatsAppMessage(payload, "req-2", {
      store,
      answerCoverage,
      persistRun,
      now: () => store.clockMs,
    });

    expect(first.reply).toMatch(/\$92[,.]50/);
    expect(second).toEqual(first);
    expect(answerCoverage).toHaveBeenCalledTimes(1);
    expect(
      store.messages.filter((m) => m.messageId === "wamid.dup-1"),
    ).toHaveLength(1);
  });

  it("reprocesses on retry after a failed run instead of returning empty reply forever", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage: realRunner, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );
    const flakyAnswer = vi
      .fn<(input: CoverageQaInput) => Promise<CoverageAgentAnswer | null>>()
      .mockRejectedValueOnce(new Error("transient provider failure"))
      .mockImplementationOnce(realRunner);

    const payload = {
      from: "+593991112244",
      message_id: "wamid.retry-fail-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    await expect(
      handleWhatsAppMessage(payload, "req-fail-1", {
        store,
        answerCoverage: flakyAnswer,
        persistRun,
        now: () => store.clockMs,
      }),
    ).rejects.toThrow("transient provider failure");

    // Retry immediately with the same message_id -> reprocesses and succeeds
    const retried = await handleWhatsAppMessage(payload, "req-fail-2", {
      store,
      answerCoverage: flakyAnswer,
      persistRun,
      now: () => store.clockMs,
    });

    expect(retried.reply).toMatch(/\$92[,.]50/);
    expect(flakyAnswer).toHaveBeenCalledTimes(2);
    expect(
      store.messages.filter((m) => m.messageId === "wamid.retry-fail-1"),
    ).toHaveLength(1);
    expect(
      store.messages.filter(
        (m) =>
          m.role === "assistant" && m.replyToMessageId === "wamid.retry-fail-1",
      ),
    ).toHaveLength(1);
  });

  it("returns 409 WhatsAppMessageInFlightError when a recent run has no reply yet, then reprocesses once stale without altering createdAt", async () => {
    const store = new InMemoryWhatsAppStore();
    const thread = await store.upsertThread("+593991112255");
    const originalCreatedAt = store.nowIso();

    // Simulate a process that persisted the inbound message and crashed before cleanup
    await store.insertUserMessage({
      threadId: thread.id,
      messageId: "wamid.inflight-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      providerTimestamp: "2026-12-03T17:00:00.000Z",
    });

    // A newer message arrives in the same thread 10s later
    store.clockMs += 10_000;
    await store.insertUserMessage({
      threadId: thread.id,
      messageId: "wamid.newer-msg",
      text: "Mensaje posterior",
      providerTimestamp: "2026-12-03T17:00:10.000Z",
    });

    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );
    const payload = {
      from: "+593991112255",
      message_id: "wamid.inflight-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    // 10 seconds after original claim: still in flight -> 409
    await expect(
      handleWhatsAppMessage(payload, "req-inflight-1", {
        store,
        answerCoverage,
        persistRun,
        now: () => store.clockMs,
      }),
    ).rejects.toBeInstanceOf(WhatsAppMessageInFlightError);
    expect(answerCoverage).not.toHaveBeenCalled();

    // Past the in-flight window: stale run -> conditionally reclaims claimedAt and reprocesses
    store.clockMs += WHATSAPP_IN_FLIGHT_WINDOW_MS;
    const recovered = await handleWhatsAppMessage(payload, "req-inflight-2", {
      store,
      answerCoverage,
      persistRun,
      now: () => store.clockMs,
    });

    expect(recovered.reply).toMatch(/\$92[,.]50/);
    expect(answerCoverage).toHaveBeenCalledTimes(1);

    // Original createdAt is untouched so reclaimed message never jumps ahead of newer messages
    const reclaimedRow = store.messages.find(
      (m) => m.role === "user" && m.messageId === "wamid.inflight-1",
    );
    expect(reclaimedRow?.createdAt).toBe(originalCreatedAt);
    expect(reclaimedRow?.claimedAt).toBe(store.nowIso());

    const orderedHistory = await store.getRecentUserMessages(thread.id, 10);
    expect(orderedHistory).toEqual([
      "Precio Plan Salud Total para hombre 35 Costa titular",
      "Mensaje posterior",
    ]);
  });

  it("allows only one of two concurrent stale retries to reclaim and run the agent", async () => {
    const store = new InMemoryWhatsAppStore();
    const thread = await store.upsertThread("+593991112266");
    await store.insertUserMessage({
      threadId: thread.id,
      messageId: "wamid.stale-race-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      providerTimestamp: "2026-12-03T17:00:00.000Z",
    });

    // Advance past the 30s in-flight window so the message is stale
    store.clockMs += WHATSAPP_IN_FLIGHT_WINDOW_MS + 5_000;

    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );
    const payload = {
      from: "+593991112266",
      message_id: "wamid.stale-race-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    const [r1, r2] = await Promise.allSettled([
      handleWhatsAppMessage(payload, "req-race-1", {
        store,
        answerCoverage,
        persistRun,
        now: () => store.clockMs,
      }),
      handleWhatsAppMessage(payload, "req-race-2", {
        store,
        answerCoverage,
        persistRun,
        now: () => store.clockMs,
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (fulfilled[0]?.status === "fulfilled") {
      expect(fulfilled[0].value.reply).toMatch(/\$92[,.]50/);
    }
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toBeInstanceOf(WhatsAppMessageInFlightError);
    }

    // Exactly one coverage run and exactly one stored assistant reply
    expect(answerCoverage).toHaveBeenCalledTimes(1);
    expect(
      store.messages.filter(
        (m) =>
          m.role === "assistant" && m.replyToMessageId === "wamid.stale-race-1",
      ),
    ).toHaveLength(1);
  });

  it("treats a unique violation on assistant reply_to_message_id as a duplicate and returns the stored reply", async () => {
    const store = new InMemoryWhatsAppStore();
    const { answerCoverage: baseRunner, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const payload = {
      from: "+593991112277",
      message_id: "wamid.assist-dup-1",
      text: "Precio Plan Salud Total para hombre 35 Costa titular",
      timestamp: "2026-12-03T17:00:00.000Z",
    };

    // Simulate another worker persisting the assistant reply right before this run inserts
    const racingAnswer = vi.fn<
      (input: CoverageQaInput) => Promise<CoverageAgentAnswer | null>
    >(async (input) => {
      const answer = await baseRunner(input);
      const thread = store.threads.get(payload.from);
      if (thread) {
        await store.insertAssistantMessage({
          threadId: thread.id,
          replyToMessageId: payload.message_id,
          text: "Respuesta canónica ya guardada.",
        });
      }
      return answer;
    });

    const res = await handleWhatsAppMessage(payload, "req-assist-dup", {
      store,
      answerCoverage: racingAnswer,
      persistRun,
      now: () => store.clockMs,
    });

    expect(res).toEqual({ reply: "Respuesta canónica ya guardada." });
    expect(
      store.messages.filter(
        (m) =>
          m.role === "assistant" && m.replyToMessageId === "wamid.assist-dup-1",
      ),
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
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );

    expect(res).toEqual({ reply: "" });
    expect(answerCoverage).not.toHaveBeenCalled();
    expect(
      store.messages.some(
        (m) => m.role === "user" && m.messageId === "wamid.handoff-1",
      ),
    ).toBe(true);

    // Repeated message_id on handoff turn still returns empty reply (never 409)
    const repeated = await handleWhatsAppMessage(
      {
        from: "+593992223344",
        message_id: "wamid.handoff-1",
        text: "Hola, ¿ya revisaron mi caso?",
        timestamp: "2026-12-03T17:05:00.000Z",
      },
      "req-handoff-dup",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );
    expect(repeated).toEqual({ reply: "" });
  });

  it("asks which plan instead of falling back to candidates[0] when no plan is named", async () => {
    const store = new InMemoryWhatsAppStore();
    store.candidates = [
      {
        id: "pv-a",
        is_demo: false,
        plan: {
          id: "plan-a",
          name: "Plan Esencial",
          is_demo: false,
          insurer: { name: "SaludSA", is_demo: false },
        },
      },
      {
        id: "pv-b",
        is_demo: false,
        plan: {
          id: "plan-b",
          name: "Plan Integral",
          is_demo: false,
          insurer: { name: "Humana", is_demo: false },
        },
      },
    ];
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593993330001",
        message_id: "wamid.noplan-named",
        text: "Precio para hombre de 35 años en Costa",
        timestamp: "2026-12-03T17:08:00.000Z",
      },
      "req-noplan-named",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );

    expect(answerCoverage).not.toHaveBeenCalled();
    expect(res.reply).toContain("Plan Esencial");
    expect(res.reply).toContain("Plan Integral");
    expect(res.reply).not.toMatch(/\$\d/);
    expect(persistRun).toHaveBeenCalledTimes(1);
  });

  it("asks user to choose when insurer substring matches multiple plans instead of picking the first", async () => {
    const store = new InMemoryWhatsAppStore();
    store.candidates = [
      {
        id: "pv-saludsa-1",
        is_demo: false,
        plan: {
          id: "plan-saludsa-1",
          name: "Plan Esencial",
          is_demo: false,
          insurer: { name: "SaludSA", is_demo: false },
        },
      },
      {
        id: "pv-saludsa-2",
        is_demo: false,
        plan: {
          id: "plan-saludsa-2",
          name: "Plan Ejecutivo",
          is_demo: false,
          insurer: { name: "SaludSA", is_demo: false },
        },
      },
    ];
    const { answerCoverage, persistRun } = createHarnessRunner(
      buildContext(FIXTURE_TARIFFS),
    );

    const res = await handleWhatsAppMessage(
      {
        from: "+593993330002",
        message_id: "wamid.ambig-insurer",
        text: "¿Cuánto cuesta SaludSA para hombre 35 Costa?",
        timestamp: "2026-12-03T17:09:00.000Z",
      },
      "req-ambig-insurer",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );

    expect(answerCoverage).not.toHaveBeenCalled();
    expect(res.reply).toContain("Plan Esencial");
    expect(res.reply).toContain("Plan Ejecutivo");
    expect(res.reply).not.toMatch(/\$\d/);
    expect(persistRun).toHaveBeenCalledTimes(1);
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
        text: "¿El Plan Salud Total cubre cirugía estética o tratamientos experimentales?",
        timestamp: "2026-12-03T17:10:00.000Z",
      },
      "req-abstain",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );

    expect(res.reply).not.toMatch(/\d/);
    expect(res.reply).not.toContain("$");
    expect(res.reply.toLowerCase()).toContain("hablar con un asesor");
    expect(persistRun).toHaveBeenCalledTimes(1);
  });

  it("abstains and logs run when no published non-demo plan version is available", async () => {
    const store = new InMemoryWhatsAppStore();
    store.candidates = [];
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
      { store, answerCoverage, persistRun, now: () => store.clockMs },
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

    // Turn 1: names plan, asks for quote with no dimensions
    const turn1 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-1",
        text: "Hola, quiero cotizar el Plan Salud Total",
        timestamp: "2026-12-03T17:20:00.000Z",
      },
      "req-q1",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );
    expect(turn1.reply.toLowerCase()).toContain("edad");
    expect(turn1.reply.toLowerCase()).toContain("género");
    expect(turn1.reply.toLowerCase()).toContain("región");
    expect(turn1.reply).not.toMatch(/\$\d/);

    // Turn 2: provides age and gender, reuses remembered thread plan, still missing region
    store.clockMs += 1_000;
    const turn2 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-2",
        text: "Soy hombre de 35 años",
        timestamp: "2026-12-03T17:21:00.000Z",
      },
      "req-q2",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
    );
    expect(turn2.reply.toLowerCase()).toContain("región");
    expect(turn2.reply).not.toMatch(/\$\d/);

    // Turn 3: provides region -> quotes exact tool price ($92.50 / $92,50)
    store.clockMs += 1_000;
    const turn3 = await handleWhatsAppMessage(
      {
        from: "+593994445566",
        message_id: "wamid.quote-3",
        text: "Costa",
        timestamp: "2026-12-03T17:22:00.000Z",
      },
      "req-q3",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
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
        text: "¿El Plan Salud Total incluye maternidad para mujer de 30 años en Sierra?",
        timestamp: "2026-12-03T17:30:00.000Z",
      },
      "req-mat",
      { store, answerCoverage, persistRun, now: () => store.clockMs },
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
      { store, answerCoverage, persistRun, now: () => store.clockMs },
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
      { store, answerCoverage, persistRun, now: () => store.clockMs },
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
      store.clockMs += 1_000;
      await handleWhatsAppMessage(
        {
          from: phone,
          message_id: `wamid.ctx-${i}`,
          text: `Consulta sobre Plan Salud Total número ${i}`,
          timestamp: `2026-12-03T17:${String(i).padStart(2, "0")}:00.000Z`,
        },
        `req-ctx-${i}`,
        { store, answerCoverage, persistRun, now: () => store.clockMs },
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
