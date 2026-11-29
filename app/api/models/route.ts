import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { MODELS, PLANS, PLAN_ORDER, planAllows, discountCents } from "@/lib/ai/config";
import { getSummary } from "@/lib/credits";
import { providerConfigured, gatewayModels } from "@/lib/ai/provider";
import { effectivePlan, roleOf } from "@/lib/admin";

// The model registry the frontend renders from. All access rules and credit
// costs are computed here on the server — the client never decides access.
export async function GET() {
  const user = await getSessionUser();
  const credits = user ? await getSummary(user.id) : null;
  const role = user ? roleOf(user) : "user";
  const plan = effectivePlan({
    email: user?.email ?? "",
    role: user?.role ?? null,
    plan: user?.plan ?? credits?.plan ?? null,
  });
  const unlimited = role === "owner" ? true : credits?.unlimited ?? false;
  const list = await gatewayModels();
  const models = await Promise.all(
    MODELS.map(async (m) => ({
      id: m.id,
      name: m.name,
      provider: m.provider,
      description: m.description,
      status: m.status,
      minPlan: m.minPlan,
      allowed: planAllows(plan, m),
      // Availability comes from the account's own model list, so the picker never
      // offers a model the key cannot call.
      available: list === null ? true : list.includes(m.id),
      creditsPer1kIn: m.creditsPer1kIn,
      creditsPer1kOut: m.creditsPer1kOut,
      contextLength: m.contextLength,
      vision: m.vision,
      reasoning: m.reasoning,
    })),
  );
  return NextResponse.json({
    configured: await providerConfigured(),
    plan,
    role,
    status: user ? (user.status ?? "active") : "active",
    unlimited,
    balance: unlimited ? null : credits?.balance ?? null,
    remaining: unlimited ? null : (credits?.remaining ?? null),
    models,
    plans: PLAN_ORDER.filter((id) => id !== "xmax" || role === "owner").map((id) => {
      const p = PLANS[id];
      return {
        id,
        name: p.name,
        priceCents: p.priceCents,
        priceAfterPromoCents: id === "free" ? 0 : discountCents(p),
        promoPercent: p.promoPercent,
        monthlyCredits: p.monthlyCredits,
        buildRuns: p.buildRuns,
        features: p.features,
        blurb: p.blurb,
      };
    }),
  });
}
