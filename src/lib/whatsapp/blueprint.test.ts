import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { whatsAppAgentRequestSchema } from "@/lib/whatsapp/schema";

const INTEGRATIONS_DIR = join(process.cwd(), "integrations/make");
const BLUEPRINT_PATH = join(
  INTEGRATIONS_DIR,
  "coveru-whatsapp-agent.blueprint.json",
);

interface BlueprintModule {
  id: number;
  module: string;
  version: number;
  parameters?: Record<string, unknown>;
  mapper?: Record<string, unknown>;
  filter?: {
    name?: string;
    conditions?: Array<Array<{ a: string; b: string; o: string }>>;
  };
}

interface Blueprint {
  name: string;
  description?: string;
  flow: BlueprintModule[];
  metadata: Record<string, unknown>;
}

function loadBlueprint(): Blueprint {
  return JSON.parse(readFileSync(BLUEPRINT_PATH, "utf-8")) as Blueprint;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStrings(item, out);
    }
  }
  return out;
}

/**
 * Replaces each `{{toJSON(...)}}` mapping (one level of nested parens, which covers
 * `toJSON(formatDate(x; "X"))`) with a fixed placeholder so the body can be parsed.
 */
function stripMappings(jsonStringBody: string): string {
  return jsonStringBody.replace(
    /\{\{toJSON\(((?:[^()]|\([^()]*\))*)\)\}\}/g,
    '"__MAPPED__"',
  );
}

describe("Make blueprint (integrations/make)", () => {
  it("parses as JSON and keeps the module order Make needs", () => {
    const blueprint = loadBlueprint();

    expect(blueprint.name).toBe("CoverU WhatsApp agent v1");
    expect(blueprint.flow.map((module) => module.module)).toEqual([
      "whatsapp-business-cloud:watchEvents",
      "util:SetVariable2",
      "http:MakeRequest",
      "whatsapp-business-cloud:sendMessage",
    ]);
    expect(blueprint.metadata).toMatchObject({ instant: true, version: 1 });
  });

  it("posts to the CoverU WhatsApp agent route with the schema body shape", () => {
    const blueprint = loadBlueprint();
    const httpModule = blueprint.flow.find(
      (module) => module.module === "http:MakeRequest",
    );
    const mapper = httpModule?.mapper ?? {};

    expect(mapper.url).toBe("{{2.BASE_URL}}/api/whatsapp/agent");
    expect(String(mapper.url)).toContain("/api/whatsapp/agent");
    expect(mapper.method).toBe("post");
    expect(mapper.contentType).toBe("json");
    expect(mapper.parseResponse).toBe(true);
    expect(mapper.timeout).toBe(90);

    const body = JSON.parse(
      stripMappings(String(mapper.jsonStringBodyContent)),
    ) as Record<string, string>;

    expect(Object.keys(body).sort()).toEqual([
      "from",
      "message_id",
      "text",
      "timestamp",
    ]);
    for (const value of Object.values(body)) {
      expect(value).toBe("__MAPPED__");
    }

    const parsed = whatsAppAgentRequestSchema.safeParse({
      from: "+593991234567",
      message_id: "wamid.blueprint",
      text: "Hola",
      timestamp: "2026-12-03T17:00:00Z",
    });
    expect(parsed.success).toBe(true);
  });

  it("uses an API-key keychain (placeholder id) and no literal secret in the JSON", () => {
    const blueprint = loadBlueprint();
    const httpModule = blueprint.flow.find(
      (module) => module.module === "http:MakeRequest",
    );

    expect(httpModule?.parameters).toMatchObject({
      authenticationType: "apiKey",
      apiKeyKeychain: 0,
    });

    const strings = collectStrings(blueprint);
    for (const value of strings) {
      expect(value).not.toMatch(/Bearer\s+\S/);
      expect(value).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/);
      expect(value).not.toMatch(/cov_[A-Za-z0-9_]{8,}/);
      expect(value).not.toMatch(/EAA[A-Za-z0-9]{20,}/);
      expect(value).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    }

    // Connections and webhooks stay placeholders so each Make org binds its own
    expect(
      blueprint.flow.map((module) => module.parameters ?? {}),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ __IMTHOOK__: 0 }),
        expect.objectContaining({ __IMTCONN__: 0 }),
      ]),
    );
  });

  it("sends the reply back on WhatsApp only when the reply is non-empty", () => {
    const blueprint = loadBlueprint();
    const sendModule = blueprint.flow.find(
      (module) => module.module === "whatsapp-business-cloud:sendMessage",
    );
    const mapper = sendModule?.mapper ?? {};

    expect(mapper.to).toBe("{{1.messages[].from}}");
    expect(mapper.type).toBe("text");
    expect((mapper.text as { body?: string }).body).toBe("{{3.data.reply}}");
    expect((mapper.context as { message_id?: string }).message_id).toBe(
      "{{1.messages[].id}}",
    );

    const conditions = sendModule?.filter?.conditions?.[0] ?? [];
    expect(conditions).toEqual([
      { a: "{{3.data.reply}}", b: "", o: "text:notequal" },
    ]);
  });

  it("ignores status and media events by filtering on inbound text", () => {
    const blueprint = loadBlueprint();
    const httpModule = blueprint.flow.find(
      (module) => module.module === "http:MakeRequest",
    );
    const conditions = httpModule?.filter?.conditions?.[0] ?? [];

    expect(conditions.map((condition) => condition.a)).toEqual([
      "{{1.messages[].type}}",
      "{{1.messages[].text.body}}",
    ]);
    expect(conditions[0].b).toBe("text");
  });

  it("ships English and Spanish connect guides with at most five steps", () => {
    const guides = ["CONNECT.md", "CONNECT.es.md"];

    for (const guide of guides) {
      const path = join(INTEGRATIONS_DIR, guide);
      expect(existsSync(path)).toBe(true);

      const content = readFileSync(path, "utf-8");
      const steps = content.match(/^##\s+.*\b(Step|Paso)\s+\d+/gim) ?? [];
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.length).toBeLessThanOrEqual(5);
      expect(content).toContain("COVERU_API_KEY");
      expect(content).toContain("BASE_URL");
      expect(content).toContain("/api/whatsapp/agent");
    }
  });
});
