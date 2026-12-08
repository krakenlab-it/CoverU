import type { CoverageAgentAnswer } from "@/lib/coverage/agent/types";
import type { ParsedQuestion } from "@/lib/coverage/question-parser";
import type { PlanMatchOption } from "@/lib/whatsapp/store";

const MAX_WHATSAPP_REPLY_LENGTH = 900;
const MAX_LISTED_PLANS = 5;

const HANDOFF_REQUEST_PATTERN =
  /\b(hablar\s+con\s+(?:un|una)?\s*asesor(?:a)?|quiero\s+(?:un|una)?\s*asesor(?:a)?|pasar(?:me)?\s+con\s+(?:un|una)?\s*asesor(?:a)?|agente\s+humano|persona\s+real|ayuda\s+humana|contactar\s+(?:a\s+)?(?:un|una)?\s*asesor(?:a)?)\b/i;

export const WHATSAPP_HANDOFF_CONFIRMATION =
  "Claro, te paso con un asesor de CoverÜ. En breve alguien de nuestro equipo te escribirá por aquí.";

export const WHATSAPP_ABSTAIN_REPLY =
  "No cuento con información verificada en el catálogo para responder eso con certeza. Si deseas, escribe 'hablar con un asesor' y te conectamos con nuestro equipo.";

const ASESOR_OFFER =
  "Si prefieres, puedes escribir 'hablar con un asesor' para recibir ayuda personalizada.";

export function isHandoffRequest(text: string): boolean {
  return HANDOFF_REQUEST_PATTERN.test(text);
}

/**
 * Strips markdown formatting (tables, headings, emphasis, code fences, links)
 * so every outbound WhatsApp message is concise plain text.
 */
export function toWhatsAppPlainText(input: string): string {
  const withoutTables = input
    .split("\n")
    .filter((line) => !/^\s*\|[\s:-]+\|\s*$/.test(line))
    .map((line) =>
      /^\s*\|.*\|\s*$/.test(line)
        ? line
            .replace(/^\s*\|\s*/, "")
            .replace(/\s*\|\s*$/, "")
            .split(/\s*\|\s*/)
            .join(" - ")
        : line,
    )
    .join("\n");

  const cleaned = withoutTables
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (cleaned.length <= MAX_WHATSAPP_REPLY_LENGTH) {
    return cleaned;
  }

  return `${cleaned.slice(0, MAX_WHATSAPP_REPLY_LENGTH - 1).trimEnd()}…`;
}

function formatPlanOptionLabel(option: PlanMatchOption): string {
  return option.insurerName
    ? `${option.planName} (${option.insurerName})`
    : option.planName;
}

export function formatPlanClarificationPrompt(
  options: PlanMatchOption[],
  mode: "ambiguous" | "none",
): string {
  if (options.length === 0) {
    return WHATSAPP_ABSTAIN_REPLY;
  }

  const listed = options
    .slice(0, MAX_LISTED_PLANS)
    .map(formatPlanOptionLabel)
    .join(", ");

  if (mode === "ambiguous") {
    return toWhatsAppPlainText(
      `Encontré más de un plan que coincide: ${listed}. ¿Cuál de estos planes quieres consultar? ${ASESOR_OFFER}`,
    );
  }

  return toWhatsAppPlainText(
    `¿Sobre qué plan deseas consultar? Puedes indicarme el nombre del plan (por ejemplo: ${listed}). ${ASESOR_OFFER}`,
  );
}

function formatMissingQuotePrompt(slots: ParsedQuestion): string {
  const missing: string[] = [];
  if (slots.age == null) missing.push("edad");
  if (!slots.gender) missing.push("género (hombre o mujer)");
  if (!slots.region) missing.push("región (Costa, Sierra, Austro o Nacional)");

  if (missing.length === 0) {
    return `No encontré una tarifa publicada para esos datos. ${ASESOR_OFFER}`;
  }

  return `Para cotizarte necesito tu ${missing.join(", ")}. Si prefieres, también puedes escribir 'hablar con un asesor'.`;
}

function hasGroundedToolData(answer: CoverageAgentAnswer): boolean {
  if (answer.abstained) return false;
  if (answer.matched_tariff != null) return true;
  if (answer.citations.length > 0) return true;
  return answer.status !== "unknown";
}

/**
 * Formats a coverage agent answer into short, plain-text WhatsApp Spanish.
 * Enforces strict abstention (zero invented figures) whenever no grounded tool
 * data supports the response.
 */
export function formatWhatsAppReply(
  answer: CoverageAgentAnswer | null,
  slots: ParsedQuestion,
): string {
  if (!answer) {
    if (slots.intent === "price_quote" || slots.intent === "compare_ages") {
      const missingCount =
        (slots.age == null ? 1 : 0) +
        (!slots.gender ? 1 : 0) +
        (!slots.region ? 1 : 0);
      if (missingCount > 0) {
        return formatMissingQuotePrompt(slots);
      }
    }
    return WHATSAPP_ABSTAIN_REPLY;
  }

  if (answer.abstained) {
    return WHATSAPP_ABSTAIN_REPLY;
  }

  if (
    answer.status === "unknown" &&
    (slots.intent === "price_quote" || slots.intent === "compare_ages")
  ) {
    const missing = slots.age == null || !slots.gender || !slots.region;
    if (missing) {
      return formatMissingQuotePrompt(slots);
    }
    return `No encontré una tarifa publicada que coincida con esos criterios. ${ASESOR_OFFER}`;
  }

  if (!hasGroundedToolData(answer)) {
    return WHATSAPP_ABSTAIN_REPLY;
  }

  const plain = toWhatsAppPlainText(answer.answer);
  if (!plain) {
    return WHATSAPP_ABSTAIN_REPLY;
  }

  if (answer.status === "conditional" || answer.status === "not_covered") {
    return toWhatsAppPlainText(`${plain} ${ASESOR_OFFER}`);
  }

  return plain;
}
