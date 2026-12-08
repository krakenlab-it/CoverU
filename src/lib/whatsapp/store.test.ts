import { describe, expect, it } from "vitest";
import {
  resolvePlanSelection,
  type PlanVersionCandidate,
} from "@/lib/whatsapp/store";

const CANDIDATES: PlanVersionCandidate[] = [
  {
    id: "pv-demo-1",
    is_demo: true,
    plan: {
      id: "plan-demo",
      name: "Plan Demo Salud",
      is_demo: true,
      insurer: { name: "DemoSeguros", is_demo: true },
    },
  },
  {
    id: "pv-saludsa-basic-v2",
    is_demo: false,
    plan: {
      id: "plan-saludsa-basic",
      name: "Plan Esencial",
      is_demo: false,
      insurer: { name: "SaludSA", is_demo: false },
    },
  },
  {
    id: "pv-saludsa-basic-v1",
    is_demo: false,
    plan: {
      id: "plan-saludsa-basic",
      name: "Plan Esencial",
      is_demo: false,
      insurer: { name: "SaludSA", is_demo: false },
    },
  },
  {
    id: "pv-saludsa-plus",
    is_demo: false,
    plan: {
      id: "plan-saludsa-plus",
      name: "Plan Ejecutivo",
      is_demo: false,
      insurer: { name: "SaludSA", is_demo: false },
    },
  },
  {
    id: "pv-humana-solo",
    is_demo: false,
    plan: {
      id: "plan-humana-solo",
      name: "Plan Integral",
      is_demo: false,
      insurer: { name: "Humana", is_demo: false },
    },
  },
  {
    id: "pv-humana-demo",
    is_demo: false,
    plan: {
      id: "plan-humana-demo",
      name: "Plan Piloto Interno",
      is_demo: true,
      insurer: { name: "Humana", is_demo: false },
    },
  },
];

describe("resolvePlanSelection", () => {
  it("never falls back to candidates[0] when no plan or insurer is named", () => {
    const res = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: null,
      text: "Hola, quiero cotizar un seguro médico para hombre de 35 años en Costa",
    });

    expect(res.status).toBe("none");
    if (res.status === "none") {
      expect(res.availablePlans.map((p) => p.planVersionId)).toEqual([
        "pv-saludsa-basic-v2",
        "pv-saludsa-plus",
        "pv-humana-solo",
      ]);
    }
  });

  it("always filters out is_demo plan versions, plans, and insurers even if named", () => {
    const resDemoVersion = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: null,
      text: "Quiero cotizar Plan Demo Salud de DemoSeguros",
    });
    expect(resDemoVersion.status).toBe("none");
    if (resDemoVersion.status === "none") {
      expect(
        resDemoVersion.availablePlans.some(
          (p) => p.planVersionId === "pv-demo-1" || p.planVersionId === "pv-humana-demo",
        ),
      ).toBe(false);
    }

    const resDemoPlan = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: "pv-demo-1",
      text: "Plan Piloto Interno",
    });
    expect(resDemoPlan.status).toBe("none");
  });

  it("returns ambiguous when an insurer name matches more than one non-demo plan", () => {
    const res = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: null,
      text: "¿Cuánto cuesta un plan de SaludSA para hombre 35 Costa?",
    });

    expect(res.status).toBe("ambiguous");
    if (res.status === "ambiguous") {
      expect(res.options.map((o) => o.planVersionId)).toEqual([
        "pv-saludsa-basic-v2",
        "pv-saludsa-plus",
      ]);
    }
  });

  it("matches when an insurer has exactly one non-demo plan (ignoring demo plans)", () => {
    const res = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: null,
      text: "¿Cuánto cuesta Humana para mujer 30 Sierra?",
    });

    expect(res).toEqual({
      status: "matched",
      planVersionId: "pv-humana-solo",
    });
  });

  it("deduplicates versions of the same plan and matches the latest published version", () => {
    const res = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: null,
      text: "Cotiza Plan Esencial para hombre 35 Costa",
    });

    expect(res).toEqual({
      status: "matched",
      planVersionId: "pv-saludsa-basic-v2",
    });
  });

  it("reuses preferredPlanVersionId on follow-up turns when no new plan is named", () => {
    const res = resolvePlanSelection(CANDIDATES, {
      preferredPlanVersionId: "pv-saludsa-plus",
      text: "Costa",
    });

    expect(res).toEqual({
      status: "matched",
      planVersionId: "pv-saludsa-plus",
    });
  });

  it("returns none with empty list when only demo plans exist", () => {
    const demoOnly = CANDIDATES.filter(
      (c) => c.id === "pv-demo-1" || c.id === "pv-humana-demo",
    );
    const res = resolvePlanSelection(demoOnly, {
      preferredPlanVersionId: null,
      text: "Quiero cotizar",
    });

    expect(res).toEqual({ status: "none", availablePlans: [] });
  });
});
