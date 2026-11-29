// Central Xecoge AI configuration: model registry and subscription plans.
// Everything the credit/billing/model-access system enforces lives here.
//
// Gateway: api.xingchiapi.com speaks only the OpenAI **Responses** API
// (`POST /v1/responses`); `/v1/chat/completions` answers
// chat_completions_disabled. It also refuses clients that do not look like an
// approved coding agent (403 client_not_allowed), which lib/ai/provider.ts
// handles with a client User-Agent.
export const XINGCHI_BASE_URL = process.env.XINGCHI_BASE_URL ?? "https://api.xingchiapi.com/v1";

// Key of the gateway account. One API key serves every group the account has:
// GET /v1/models lists the models that key can actually call, so the picker is
// built from that list instead of assuming a model per key.
export const PRIMARY_KEY_ENV = "XINGCHI_API_KEY";

export type PlanId = "free" | "plus" | "pro" | "max" | "xmax";

// Lowest to highest. `planAllows` compares positions in this list.
export const PLAN_ORDER: PlanId[] = ["free", "plus", "pro", "max", "xmax"];

export const PLAN_LABEL: Record<PlanId, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
  xmax: "Xecoge Max",
};

export type ModelEntry = {
  id: string; // gateway model id used for routing
  name: string; // only this is shown in the picker — never the vendor
  provider: string; // gateway pool, kept for diagnostics only
  minPlan: PlanId;
  description?: string;
  creditsPer1kIn: number; // credits per 1,000 input tokens
  creditsPer1kOut: number; // credits per 1,000 output tokens
  contextLength: number;
  maxOutput: number;
  vision: boolean;
  reasoning: boolean;
  status: "available" | "degraded";
};

// Both ids answer on the gateway (verified live 2026-11-28 through
// POST /v1/responses with a streaming SSE call). Nothing else is listed: a
// picker full of ids the key's group cannot serve is worse than a short list.
export const MODELS: ModelEntry[] = [
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    provider: "openai",
    minPlan: "free",
    description: "Fast, capable default",
    creditsPer1kIn: 0.1,
    creditsPer1kOut: 0.4,
    contextLength: 200_000,
    maxOutput: 32_768,
    vision: false,
    reasoning: true,
    status: "available",
  },
  {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    provider: "openai",
    minPlan: "free",
    description: "Deepest reasoning",
    creditsPer1kIn: 0.12,
    creditsPer1kOut: 0.48,
    contextLength: 200_000,
    maxOutput: 32_768,
    vision: false,
    reasoning: true,
    status: "available",
  },
];

export const DEFAULT_MODEL_ID = "gpt-6.1-sol";

export const FALLBACKS: Record<string, string[]> = {
  "gpt-6.1-sol": ["gpt-6-astra"],
  "gpt-6-astra": ["gpt-6.1-sol"],
};

/** Models to try in order when `id` fails upstream (429, 5xx, group refusal). */
export function fallbacksFor(id: string): string[] {
  return (FALLBACKS[id] ?? []).filter((candidate) => candidate !== id && Boolean(getModel(candidate)));
}

export type PlanConfig = {
  id: PlanId;
  name: string;
  priceCents: number; // full monthly price (0 = free)
  promoPercent: number; // current promotion discount (0 = none)
  monthlyCredits: number;
  monthlyTokens: number; // soft token allowance reported on the dashboard
  buildRuns: number; // Build-mode requests per month (-1 = unlimited)
  requestsPerDay: number; // rate limit (-1 = unlimited)
  maxOutputTokens: number; // per-response cap enforced server-side
  features: string[];
  blurb: string;
};

export const PROMO_PERCENT = 50;

// The ladder: Free → Plus → Pro → Max, plus the internal Xecoge Max that the
// owner hands out. Every plan except Free is paid; the 50% launch promotion
// applies to the price shown at checkout.
export const PLANS: Record<PlanId, PlanConfig> = {
  free: {
    id: "free",
    name: "Free",
    priceCents: 0,
    promoPercent: 0,
    monthlyCredits: 100,
    monthlyTokens: 500_000,
    buildRuns: 3,
    requestsPerDay: 30,
    maxOutputTokens: 4096,
    features: ["100 credits a month", "Every chat model", "3 Build runs a month", "30 requests a day"],
    blurb: "Try real AI models",
  },
  plus: {
    id: "plus",
    name: "Plus",
    priceCents: 1500,
    promoPercent: PROMO_PERCENT,
    monthlyCredits: 2_000,
    monthlyTokens: 5_000_000,
    buildRuns: 25,
    requestsPerDay: 200,
    maxOutputTokens: 8192,
    features: ["2,000 credits a month", "Every chat model", "25 Build runs a month", "200 requests a day"],
    blurb: "More credits, more models",
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceCents: 2500,
    promoPercent: PROMO_PERCENT,
    monthlyCredits: 6_000,
    monthlyTokens: 20_000_000,
    buildRuns: 100,
    requestsPerDay: 600,
    maxOutputTokens: 16_384,
    features: ["6,000 credits a month", "Frontier models unlocked", "100 Build runs a month", "600 requests a day"],
    blurb: "Frontier models unlocked",
  },
  max: {
    id: "max",
    name: "Max",
    priceCents: 7000,
    promoPercent: PROMO_PERCENT,
    monthlyCredits: 20_000,
    monthlyTokens: 100_000_000,
    buildRuns: -1,
    requestsPerDay: -1,
    maxOutputTokens: 32_768,
    features: ["Unlimited requests", "Everything unlocked", "Unlimited Build runs", "Highest limits"],
    blurb: "Everything, at the highest limits",
  },
  xmax: {
    id: "xmax",
    name: "Xecoge Max",
    priceCents: 0,
    promoPercent: 0,
    monthlyCredits: 0, // ignored: unlimited flag on user_credits governs balance
    monthlyTokens: -1,
    buildRuns: -1,
    requestsPerDay: -1,
    maxOutputTokens: 32_768,
    features: ["Unlimited platform credits", "Everything unlocked", "Reserved for the owner and staff"],
    blurb: "Exclusive internal plan — unlimited platform credits",
  },
};

export function creditsFor(model: ModelEntry, inputTokens: number, outputTokens: number): number {
  const raw = (inputTokens / 1000) * model.creditsPer1kIn + (outputTokens / 1000) * model.creditsPer1kOut;
  return Math.max(1, Math.ceil(raw));
}

export function planAllows(plan: PlanId, model: ModelEntry): boolean {
  return PLAN_ORDER.indexOf(plan) >= PLAN_ORDER.indexOf(model.minPlan);
}

export function normalizePlan(plan: string | null | undefined): PlanId {
  const value = (plan ?? "").trim().toLowerCase();
  if (value === "xmax") return "xmax";
  if (value === "max") return "max";
  if (value === "pro") return "pro";
  if (value === "plus") return "plus";
  return "free";
}

export function getModel(id: string): ModelEntry | undefined {
  return MODELS.find((m) => m.id === id);
}

export function getModelOrThrow(id: string): ModelEntry {
  const m = getModel(id);
  if (!m) throw new Error(`Unknown model: ${id}`);
  return m;
}

export function discountCents(plan: PlanConfig): number {
  return Math.round(plan.priceCents * (1 - plan.promoPercent / 100));
}
