import type { TariffGender, TariffMaternidad, TariffRegion, GrupoAsegurado } from "@/lib/catalog-enums";
import type { FunnelSource, FunnelStep } from "@/lib/analytics/funnel-events";
import type { LeadIntent } from "@/lib/leads/consent";
import type {
  HealthAccessKind,
  HealthActorKind,
  HealthResourceType,
} from "@/lib/health/types";

export interface Insurer {
  id: string;
  name: string;
  slug: string;
  logo_url: string | null;
  is_demo: boolean;
  created_at: string;
}

export interface Plan {
  id: string;
  insurer_id: string;
  name: string;
  description: string | null;
  coverage_summary: string | null;
  natural_key_plan_id?: string | null;
  status?: "active" | "inactive" | "archived";
  coverage_provenance?: string | null;
  copay_provenance?: string | null;
  waiting_period_provenance?: string | null;
  is_demo: boolean;
  created_at: string;
  insurer?: Insurer;
}

export interface Tariff {
  id: string;
  plan_id: string;
  plan_version_id?: string | null;
  age_min: number;
  age_max: number;
  gender: TariffGender;
  region: TariffRegion | "any";
  grupo_asegurado?: GrupoAsegurado | null;
  /** USD monthly tax-included (prima_mensual_con_imp) — dollars, not cents */
  monthly_price: number;
  deductible: number | null;
  copay_pct: number | null;
  annual_limit: number | null;
  maternidad?: TariffMaternidad | null;
  exclusions: string[] | null;
  tax_included?: boolean | null;
  tax_basis_raw?: string | null;
  /** Lineage only — not sellable */
  raw_monthly_price_con_imp?: number | null;
  raw_monthly_price_sin_imp?: number | null;
  periodicidad_origen?: string | null;
  vigencia_tarifario?: string | null;
  archivo_fuente?: string | null;
  source_file?: string | null;
  source_drive_id?: string | null;
  sheet?: string | null;
  excel_row?: number | null;
  load_blocked?: boolean;
  load_block_reasons?: string[] | null;
  is_demo: boolean;
  created_at: string;
  plan?: Plan;
}

export interface Lead {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  age: number | null;
  gender: string | null;
  region: string | null;
  source: string | null;
  plan_interest: string | null;
  /** Qualification profile captured by the quoter lead form. */
  dependents: number | null;
  city: string | null;
  /** Monthly budget declared by the visitor, USD tax included. */
  budget: number | null;
  current_insurance: string | null;
  /** True when the lead asked to talk to an advisor; derived server-side. */
  needs_human_followup: boolean;
  consent_granted: boolean;
  consent_version: string | null;
  consent_granted_at: string | null;
  intent: LeadIntent;
  created_at: string;
}

export interface ComparisonResult {
  tariff: Tariff;
  plan: Plan;
  insurer: Insurer;
}

/**
 * Row in public.funnel_events (KAN-240). Typed columns only: the table has no
 * JSONB payload, so health data has nowhere to land.
 */
/** Keeps the table's column types anchored to the event contract. */
export type FunnelEventSource = FunnelSource;

export interface FunnelEventRecord {
  id: string;
  organization_id: string | null;
  step: FunnelStep;
  source: FunnelSource;
  lead_intent: LeadIntent | null;
  offer_count: number | null;
  created_at: string;
}

/**
 * Append-only LOPDP audit row ("who viewed what, and when").
 * Field NAMES only — health values are never stored in this table.
 */
export interface HealthDataAccessLog {
  id: string;
  organization_id: string;
  actor_kind: HealthActorKind;
  actor_user_id: string | null;
  actor_api_key_id: string | null;
  actor_label: string | null;
  actor_role: string | null;
  resource_type: HealthResourceType;
  resource_id: string;
  subject_user_id: string | null;
  fields_accessed: string[];
  access_kind: HealthAccessKind;
  purpose: string | null;
  request_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
}
