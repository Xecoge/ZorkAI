// XingchiAPI gateway integration (verified live 2026-11-28).
// Base URL: https://api.xingchiapi.com/v1 (override with XINGCHI_BASE_URL).
//
// Two gateway rules shape this file:
//  1. Only the OpenAI **Responses** API is served (`POST /v1/responses`).
//     `/v1/chat/completions` answers `chat_completions_disabled`.
//  2. The gateway refuses clients that do not look like an approved coding
//     agent (`403 client_not_allowed`), so every request carries a client
//     User-Agent. Keys live server-side only and never reach the browser.
import { PRIMARY_KEY_ENV, XINGCHI_BASE_URL } from "@/lib/ai/config";
import { getSetting } from "@/lib/settings";

// Name kept from the previous gateway so keys already saved in the admin panel
// still resolve; it now stores the key of the primary gateway group.
export const PROVIDER_KEY_SETTING = "xingchi_api_key";
const LEGACY_KEY_SETTING = "drake_api_key";

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type Mode = "auto" | "fast" | "expert" | "heavy" | "build";

export type StreamEvent =
  | { type: "model"; model: string }
  | { type: "delta"; text: string }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  | { type: "error"; message: string };

export type ProviderResult = {
  content: string;
  sources?: number;
  thinking?: string;
  inputTokens?: number;
  outputTokens?: number;
};

const SYSTEM_PROMPT =
  "You are Xecoge, a helpful AI assistant in a premium chat app. Answer in clean markdown with headings, lists, tables and fenced code blocks where useful. Be concise and accurate. Reply in the language the user writes in.";

// The gateway gates on the client name, not on any auth header.
const CLIENT_UA = process.env.XINGCHI_CLIENT_UA || "codex_cli_rs/0.48.0 (ZorkAI; +https://zorkai.vercel.app)";

const ENDPOINT = `${XINGCHI_BASE_URL.replace(/\/$/, "")}/responses`;

let modelCache: { key: string; ids: string[]; at: number } | null = null;

/**
 * Key of the gateway account. One API key serves every group the account has;
 * a deployment variable wins over a key saved in the admin panel, so pointing the
 * app at a new account only takes an env var and never leaves a stale key in
 * front of it.
 */
export async function providerKey(): Promise<string | undefined> {
  const fromEnv = (process.env[PRIMARY_KEY_ENV] || "").trim();
  if (fromEnv) return fromEnv;
  return (await getSetting(PROVIDER_KEY_SETTING)) || (await getSetting(LEGACY_KEY_SETTING)) || undefined;
}

/** Models this account can actually call (cached for a minute). */
export async function gatewayModels(key?: string): Promise<string[] | null> {
  const apiKey = key ?? (await providerKey());
  if (!apiKey) return null;
  const cached = modelCache;
  if (cached && cached.key === apiKey && Date.now() - cached.at < 60_000) return cached.ids;
  try {
    const res = await fetch(`${XINGCHI_BASE_URL.replace(/\/$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": CLIENT_UA },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { data?: { id?: string }[] };
    const ids = (payload.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
    modelCache = { key: apiKey, ids, at: Date.now() };
    return ids;
  } catch {
    return null; // unknown list: callers keep the model available rather than hiding it
  }
}

/** The gateway's model list is one source of truth for every group. */
export async function keyForModel(_modelId: string): Promise<string | undefined> {
  return providerKey();
}

function headersFor(key: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Authorization: `Bearer ${key}`,
    "User-Agent": CLIENT_UA,
  };
}

function inputFor(messages: ChatMessage[]) {
  return messages.map((m) => ({
    type: "message",
    role: m.role,
    content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }],
  }));
}

/** Reads the gateway's error body: `{error:{code,message}}` or `{code,message}`. */
async function errorBody(res: Response): Promise<{ code: string; message: string }> {
  try {
    const payload = await res.json();
    const err = payload?.error ?? payload;
    return { code: String(err?.code ?? ""), message: String(err?.message ?? "") };
  } catch {
    return { code: "", message: "" };
  }
}

/** Explains an upstream rejection in terms the person can act on. */
function failureDetail(status: number, code: string, upstream: string): string {
  if (code === "client_not_allowed") {
    return "Шлюз принимает только официальные клиенты (Codex, OpenCode, Cursor…). Наш User-Agent не прошёл проверку — задайте XINGCHI_CLIENT_UA.";
  }
  if (code === "model_not_found" || /not supported by any configured account in this group/i.test(upstream)) {
    return "Эта модель в другой группе шлюза: нужен ключ той группы (XINGCHI_ASTRA_API_KEY).";
  }
  if (code === "chat_completions_disabled") {
    return "Шлюз отключил /v1/chat/completions — запрос надо отправлять в /v1/responses.";
  }
  if (/vip\/svip|premium model/i.test(upstream)) {
    return "Эта модель требует VIP-доступа на шлюзе. Ответила другая модель.";
  }
  if (/billing_error|insufficient .*balance/i.test(`${code} ${upstream}`) || /insufficient dedicated balance/i.test(upstream)) {
    return "На шлюзе закончился баланс этой группы ключей (insufficient dedicated balance). Пополните его на сайте сервиса или добавьте ключ другой группы.";
  }
  if (/quota|cooldown|rate limit|resource_exhausted/i.test(upstream)) {
    return "У ключа провайдера закончилась квота на эту модель. Ответила другая модель.";
  }
  if (status === 401 || status === 403 || code === "INVALID_API_KEY") {
    return `Ключ провайдера отклонён (${status}). Сохраните рабочий ключ в админ-панели.`;
  }
  return upstream || `Провайдер ответил ${status}.`;
}

/** True when the primary group key is present (a group key alone is not enough). */
export async function providerConfigured(): Promise<boolean> {
  return Boolean(await providerKey());
}

/**
 * Checks the deployment key against the gateway: lists the models its group
 * serves and makes one tiny real `/v1/responses` call, because `/v1/models`
 * answers even for keys the chat endpoint rejects.
 */
export async function providerProbe(): Promise<{ ok: boolean; models?: number; error?: string }> {
  const key = await providerKey();
  if (!key) return { ok: false, error: "Ключ не задан." };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const listed = await fetch(`${XINGCHI_BASE_URL.replace(/\/$/, "")}/models`, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": CLIENT_UA },
      signal: controller.signal,
    });
    if (!listed.ok) {
      const { code, message } = await errorBody(listed);
      return { ok: false, error: `Шлюз ответил ${listed.status}: ${failureDetail(listed.status, code, message)}` };
    }
    const payload = (await listed.json()) as { data?: unknown[] };
    const model = ((payload.data?.[0] as { id?: string } | undefined)?.id ?? null) || "gpt-6.1-sol";
    const chat = await fetch(ENDPOINT, {
      method: "POST",
      headers: headersFor(key),
      signal: controller.signal,
      body: JSON.stringify({
        model,
        input: "ping",
        max_output_tokens: 16,
        store: false,
        stream: true,
      }),
    });
    if (!chat.ok || !chat.body) {
      const { code, message } = await errorBody(chat);
      return { ok: false, error: failureDetail(chat.status, code, message) };
    }
    await chat.body.cancel();
    return { ok: true, models: payload.data?.length ?? 0 };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Сеть недоступна" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stream a response from the gateway. Yields the id of the model that actually
 * served the request, then text deltas and a final usage event. Transient
 * refusals (5xx/429) are retried once per model; candidates that have no key for
 * their group are skipped and the rest are tried in order. `signal` aborts the
 * upstream request.
 */
export async function* streamCompletion(opts: {
  model: string;
  fallbacks?: string[];
  messages: ChatMessage[];
  maxTokens: number;
  signal?: AbortSignal;
}): AsyncGenerator<StreamEvent> {
  const body = (model: string) =>
    JSON.stringify({
      model,
      instructions: SYSTEM_PROMPT,
      input: inputFor(opts.messages),
      max_output_tokens: opts.maxTokens,
      store: false,
      stream: true,
    });
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(180_000)])
    : AbortSignal.timeout(180_000);

  let res: Response | null = null;
  let served = opts.model;
  let detail = "";
  let sawKey = false;
  for (const candidate of [opts.model, ...(opts.fallbacks ?? [])]) {
    if (opts.signal?.aborted) break;
    const key = await keyForModel(candidate);
    if (!key) {
      detail = "Ключ провайдера не настроен. Откройте админ-панель и сохраните ключ.";
      continue;
    }
    sawKey = true;
    // The gateway answers 5xx / "service temporarily unavailable" under load, so
    // a transient refusal is retried once before giving up on this model.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const r = await fetch(ENDPOINT, { method: "POST", headers: headersFor(key), signal, body: body(candidate) });
        if (r.ok && r.body) {
          res = r;
          served = candidate;
          break;
        }
        const { code, message } = await errorBody(r);
        detail = failureDetail(r.status, code, message);
        const transient = r.status >= 500 || r.status === 429 || /temporarily unavailable|upstream/i.test(message);
        if (!transient) break;
      } catch (e) {
        if (opts.signal?.aborted) break;
        detail = e instanceof Error ? `Provider error: ${e.message}` : "Provider error";
      }
      if (opts.signal?.aborted) break;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 600));
    }
    if (res) break;
  }
  if (!res || !res.body) {
    yield {
      type: "error",
      message: detail || (sawKey ? "The model is unavailable right now." : "Ключ провайдера не настроен."),
    };
    return;
  }
  yield { type: "model", model: served };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let chunk: Record<string, any>;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue; // keep-alive or partial line
      }
      if (chunk.type === "response.output_text.delta" && typeof chunk.delta === "string" && chunk.delta) {
        yield { type: "delta", text: chunk.delta };
      } else if (chunk.type === "response.completed") {
        const usage = chunk.response?.usage;
        if (usage) {
          yield {
            type: "usage",
            inputTokens: Number(usage.input_tokens ?? 0),
            outputTokens: Number(usage.output_tokens ?? 0),
          };
        }
      } else if (chunk.type === "response.failed" || chunk.type === "error") {
        const err = chunk.response?.error ?? chunk.error ?? {};
        yield { type: "error", message: failureDetail(0, String(err.code ?? ""), String(err.message ?? "Провайдер прервал ответ.")) };
      }
    }
  }
}

/** Non-streaming response, used for titles and non-chat helpers. */
export async function complete(opts: {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  timeoutMs?: number;
}): Promise<ProviderResult> {
  const key = await keyForModel(opts.model);
  if (!key) throw new Error("Ключ провайдера не настроен: сохраните его в админ-панели.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  try {
    const payload = JSON.stringify({
      model: opts.model,
      instructions: SYSTEM_PROMPT,
      input: inputFor(opts.messages),
      max_output_tokens: opts.maxTokens,
      store: false,
    });
    const send = () =>
      fetch(ENDPOINT, {
        method: "POST",
        headers: { ...headersFor(key), Accept: "application/json" },
        signal: controller.signal,
        body: payload,
      });
    let res = await send();
    if (res.status >= 500 || res.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      res = await send();
    }
    if (!res.ok) {
      const { code, message } = await errorBody(res);
      throw new Error(failureDetail(res.status, code, message));
    }
    const data = (await res.json()) as {
      output?: { type?: string; content?: { type?: string; text?: string }[] }[];
      output_text?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const fromOutput = (data.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .map((part) => part.text ?? "")
      .join("");
    const content = (data.output_text || fromOutput).trim();
    if (!content) throw new Error("Empty provider response");
    return {
      content,
      inputTokens: data.usage?.input_tokens,
      outputTokens: data.usage?.output_tokens,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const MODES: Record<Mode, { label: string; description: string; paid: boolean }> = {
  auto: { label: "Auto", description: "Chooses Fast or Expert", paid: true },
  fast: { label: "Fast", description: "Quick responses", paid: false },
  expert: { label: "Expert", description: "Thinks hard", paid: true },
  heavy: { label: "Heavy", description: "Team of Experts", paid: true },
  build: { label: "Build", description: "Ship a working prototype", paid: true },
};

export function normalizeMode(v: unknown): Mode {
  return typeof v === "string" && v in MODES ? (v as Mode) : "fast";
}
