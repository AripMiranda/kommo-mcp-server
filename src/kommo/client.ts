import { config } from "../config.js";

/**
 * Cliente HTTP do Kommo.
 *
 * Decisões:
 * - Rate limit 6 req/s (o Kommo bloqueia acima de 7 req/s por integração e pode até
 *   bloquear o IP temporariamente). Janela deslizante: no máximo 6 *inícios* de requisição
 *   em qualquer intervalo de 1s, num único processo. Como o servidor é um processo só
 *   (systemd), o limite vale globalmente para todas as conversas do Claude.
 * - Retry com backoff exponencial + jitter em 429, 5xx e erros de rede; respeita Retry-After.
 *   4xx (exceto 429) não são repetidos: são erros de requisição e repetir não resolve.
 * - Paginação automática com teto (maxItems) para não estourar o contexto do modelo.
 * - O token nunca aparece em mensagens de erro nem em logs.
 */

let maxPerSecond = 6;

/** Jobs avulsos podem pedir um ritmo mais baixo (ex.: 5 req/s). Nunca acima de 6. */
export function setMaxPerSecond(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 6) throw new Error("setMaxPerSecond: use um inteiro de 1 a 6");
  maxPerSecond = n;
}
const MAX_RETRIES = 4;
const REQUEST_TIMEOUT_MS = 30_000;

const startTimes: number[] = [];
let queue: Promise<void> = Promise.resolve();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reserva um "slot" na janela de 1s. Encadeado em promise para virar uma fila FIFO. */
function acquireSlot(): Promise<void> {
  const next = queue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (startTimes.length && now - startTimes[0] >= 1000) startTimes.shift();
      if (startTimes.length < maxPerSecond) {
        startTimes.push(now);
        return;
      }
      await sleep(1000 - (now - startTimes[0]) + 5);
    }
  });
  queue = next.catch(() => undefined);
  return next;
}

export class KommoError extends Error {
  constructor(
    message: string,
    public status?: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = "KommoError";
  }
}

export type Query = Record<string, string | number | boolean | undefined | null | Array<string | number>>;

/**
 * Monta a query string no formato que o Kommo espera:
 * { "filter[pipeline_id][]": [1, 2] } -> filter[pipeline_id][]=1&filter[pipeline_id][]=2
 */
function buildQuery(q?: Query): string {
  if (!q) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) v.forEach((x) => p.append(k, String(x)));
    else p.append(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export interface RequestOptions {
  query?: Query;
  body?: unknown;
}

export async function kommoRequest<T = any>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  opts: RequestOptions = {},
): Promise<T | null> {
  const url = `${config.kommoBaseUrl}${path}${buildQuery(opts.query)}`;
  // POST cria registros (tarefa, nota): repetir após 5xx/timeout poderia duplicar.
  // Só repetimos POST em 429, quando o Kommo garantidamente não processou o pedido.
  const idempotent = method !== "POST";

  for (let attempt = 0; ; attempt++) {
    await acquireSlot();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${config.kommoToken}`,
          Accept: "application/json",
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new KommoError(
        `Falha de rede ao chamar o Kommo (${method} ${path}): ${(err as Error).message}` +
          (idempotent ? "" : " A operação pode ter sido gravada; confira antes de repetir."),
      );
    }

    // 204 = sem conteúdo (o Kommo responde assim quando uma listagem não tem resultados)
    if (res.status === 204) return null;

    if (res.ok) {
      const text = await res.text();
      return text ? (JSON.parse(text) as T) : null;
    }

    const retryable = res.status === 429 || (idempotent && res.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : backoff(attempt));
      continue;
    }

    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = undefined;
    }
    throw new KommoError(explainStatus(res.status, method, path), res.status, details);
  }
}

function backoff(attempt: number): number {
  // 1s, 2s, 4s, 8s (+ até 30% de jitter para não sincronizar retries)
  const base = 1000 * 2 ** attempt;
  return base + Math.random() * base * 0.3;
}

function explainStatus(status: number, method: string, path: string): string {
  const where = `${method} ${path}`;
  switch (status) {
    case 401:
      return `Kommo recusou o token (401) em ${where}. O token pode estar expirado ou revogado.`;
    case 402:
      return `Conta Kommo sem plano ativo (402) em ${where}.`;
    case 403:
      return `Sem permissão (403) em ${where}. Verifique os escopos/direitos da integração.`;
    case 404:
      return `Não encontrado (404) em ${where}.`;
    case 429:
      return `Limite de requisições do Kommo excedido (429) em ${where}, mesmo após novas tentativas.`;
    default:
      return `Erro ${status} do Kommo em ${where}.`;
  }
}

export const kommo = {
  get: <T = any>(path: string, query?: Query) => kommoRequest<T>("GET", path, { query }),
  post: <T = any>(path: string, body: unknown) => kommoRequest<T>("POST", path, { body }),
  patch: <T = any>(path: string, body: unknown) => kommoRequest<T>("PATCH", path, { body }),
};

export interface PaginateResult<T> {
  items: T[];
  /** true se havia mais resultados além do teto pedido */
  truncated: boolean;
}

/**
 * Paginação automática. `embeddedKey` é a chave dentro de `_embedded` (leads, contacts, events...).
 * `pageSize` padrão 250 (máximo do Kommo); events aceita no máximo 100.
 */
export async function paginate<T = any>(
  path: string,
  embeddedKey: string,
  query: Query = {},
  maxItems = 250,
  pageSize = 250,
): Promise<PaginateResult<T>> {
  const items: T[] = [];
  const limit = Math.min(pageSize, Math.max(1, maxItems));
  for (let page = 1; ; page++) {
    const data = await kommo.get(path, { ...query, limit, page });
    const batch: T[] = data?._embedded?.[embeddedKey] ?? [];
    for (const it of batch) {
      if (items.length >= maxItems) return { items, truncated: true };
      items.push(it);
    }
    const hasNext = Boolean(data?._links?.next?.href) && batch.length === limit;
    if (!hasNext) return { items, truncated: false };
    if (items.length >= maxItems) return { items, truncated: true };
  }
}

/** Divide um array em blocos (ex.: filtros de ID com limite de itens por requisição). */
export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
