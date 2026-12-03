import { z } from "zod";

function normalizeTimestamp(raw: string | number): string | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    const ms = trimmed.length <= 10 ? num * 1000 : num;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export const whatsAppAgentRequestSchema = z.object({
  from: z.string().trim().min(1, "from es requerido").max(64),
  message_id: z.string().trim().min(1, "message_id es requerido").max(255),
  text: z.string().trim().min(1, "text es requerido").max(4000),
  timestamp: z
    .union([z.string().trim().min(1), z.number().finite()])
    .transform((value, ctx) => {
      const normalized = normalizeTimestamp(value);
      if (!normalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "timestamp inválido",
        });
        return z.NEVER;
      }
      return normalized;
    }),
});

export type WhatsAppAgentRequest = z.infer<typeof whatsAppAgentRequestSchema>;

export interface WhatsAppAgentResponse {
  reply: string;
}
