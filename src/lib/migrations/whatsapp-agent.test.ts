import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "@/lib/migrations/validate";

const MIGRATION_FILE = "20261203170000_whatsapp_agent.sql";

function migrationSql(): string {
  return readFileSync(join(MIGRATIONS_DIR, MIGRATION_FILE), "utf-8");
}

function policyBodies(sql: string): string[] {
  return [...sql.matchAll(/CREATE POLICY[\s\S]*?;/g)].map((match) => match[0]);
}

describe("whatsapp_agent migration (KAN-246/248)", () => {
  it("is present once and sorted with all migrations", () => {
    const files = listMigrationFiles();
    expect(files.filter((file) => file === MIGRATION_FILE)).toHaveLength(1);
    expect(files).toContain(MIGRATION_FILE);
  });

  it("creates whatsapp_threads and whatsapp_messages with RLS enabled", () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.whatsapp_threads\s*\(/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.whatsapp_messages\s*\(/);
    expect(sql).toMatch(/ALTER TABLE public\.whatsapp_threads ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE public\.whatsapp_messages ENABLE ROW LEVEL SECURITY/);
  });

  it("has service_role policies only and zero anon/authenticated policies", () => {
    const policies = policyBodies(migrationSql());

    expect(policies).toHaveLength(2);
    for (const policy of policies) {
      expect(policy).toMatch(/\bTO\s+service_role\b/i);
      expect(policy).not.toMatch(/\b(anon|authenticated)\b/i);
    }
  });

  it("revokes all privileges from anon and authenticated", () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /REVOKE ALL ON public\.whatsapp_threads FROM anon, authenticated;/,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON public\.whatsapp_messages FROM anon, authenticated;/,
    );
  });

  it("enforces unique phone per thread, human_handoff flag, claimed_at, unique message_id, and partial unique assistant reply_to_message_id", () => {
    const sql = migrationSql();

    expect(sql).toMatch(/phone TEXT NOT NULL UNIQUE/);
    expect(sql).toMatch(/human_handoff BOOLEAN NOT NULL DEFAULT false/);
    expect(sql).toMatch(/message_id TEXT UNIQUE/);
    expect(sql).toMatch(/claimed_at TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
    expect(sql).toMatch(/role TEXT NOT NULL CHECK \(role IN \('user', 'assistant'\)\)/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_assistant_reply_to_uidx\s+ON public\.whatsapp_messages\(reply_to_message_id\)\s+WHERE role = 'assistant' AND reply_to_message_id IS NOT NULL;/,
    );
  });
});
