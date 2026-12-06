import { kommo, paginate } from "./client.js";

/**
 * Metadados da conta (funis, etapas, usuários, campos, motivos de perda, tipos de tarefa),
 * cacheados por 10 minutos.
 *
 * Por quê: quase toda resposta precisa traduzir IDs em nomes ("status_id 123" ->
 * "Orçamento enviado"). Sem cache, cada busca faria 3 a 5 chamadas extras e consumiria o
 * limite de 6 req/s. 10 minutos é um bom meio-termo: mudanças de funil/usuário são raras,
 * e quando acontecem aparecem em no máximo 10 min (ou na hora, se o servidor reiniciar).
 * Chamadas simultâneas compartilham a mesma promise (sem "estouro" de requisições no cache frio).
 */
const TTL_MS = 10 * 60 * 1000;

function cached<T>(loader: () => Promise<T>): () => Promise<T> {
  let value: { at: number; p: Promise<T> } | null = null;
  return () => {
    if (!value || Date.now() - value.at > TTL_MS) {
      const p = loader();
      value = { at: Date.now(), p };
      p.catch(() => {
        value = null; // não cacheia falha
      });
    }
    return value.p;
  };
}

export const WON_STATUS_ID = 142;
export const LOST_STATUS_ID = 143;

export interface Status {
  id: number;
  name: string;
  sort: number;
  pipelineId: number;
  type: number; // 0 = normal, 1 = "Leads de entrada" (incoming)
}
export interface Pipeline {
  id: number;
  name: string;
  sort: number;
  isMain: boolean;
  isArchive: boolean;
  statuses: Status[];
}
export interface User {
  id: number;
  name: string;
  active: boolean;
  admin: boolean;
}
export interface CustomField {
  id: number;
  name: string;
  code: string | null;
  type: string;
  enums: { id: number; value: string }[];
}

export const getPipelines = cached(async (): Promise<Pipeline[]> => {
  const data = await kommo.get("/leads/pipelines");
  const list: any[] = data?._embedded?.pipelines ?? [];
  return list
    .map((p) => ({
      id: p.id,
      name: p.name,
      sort: p.sort,
      isMain: p.is_main,
      isArchive: p.is_archive,
      statuses: ((p._embedded?.statuses ?? []) as any[])
        .map((s) => ({ id: s.id, name: s.name, sort: s.sort, pipelineId: p.id, type: s.type ?? 0 }))
        .sort((a, b) => a.sort - b.sort),
    }))
    .sort((a, b) => a.sort - b.sort);
});

export const getUsers = cached(async (): Promise<User[]> => {
  const { items } = await paginate<any>("/users", "users", {}, 1000);
  return items.map((u) => ({
    id: u.id,
    name: u.name,
    active: u.rights?.is_active ?? true,
    admin: u.rights?.is_admin ?? false,
  }));
});

function mapFields(items: any[]): CustomField[] {
  return items.map((f) => ({
    id: f.id,
    name: f.name,
    code: f.code ?? null,
    type: f.type,
    enums: ((f.enums ?? []) as any[]).map((e) => ({ id: e.id, value: e.value })),
  }));
}

export const getLeadFields = cached(async () =>
  mapFields((await paginate<any>("/leads/custom_fields", "custom_fields", {}, 2000)).items),
);
export const getContactFields = cached(async () =>
  mapFields((await paginate<any>("/contacts/custom_fields", "custom_fields", {}, 2000)).items),
);

export const getLossReasons = cached(async (): Promise<{ id: number; name: string }[]> => {
  const { items } = await paginate<any>("/leads/loss_reasons", "loss_reasons", {}, 1000);
  return items.map((r) => ({ id: r.id, name: r.name }));
});

export const getTaskTypes = cached(async (): Promise<{ id: number; name: string }[]> => {
  const data = await kommo.get("/account", { with: "task_types" });
  const list: any[] = data?._embedded?.task_types ?? [];
  // Tipos padrão do Kommo: 1 = Follow-up, 2 = Reunião
  return list.length ? list.map((t) => ({ id: t.id, name: t.name })) : [
    { id: 1, name: "Follow-up" },
    { id: 2, name: "Reunião" },
  ];
});

/* ---------- Resolução id <-> nome ---------- */

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

export async function lookups() {
  const [pipelines, users] = await Promise.all([getPipelines(), getUsers()]);
  const pipelineById = new Map(pipelines.map((p) => [p.id, p]));
  const statusByKey = new Map<string, Status>();
  for (const p of pipelines) for (const s of p.statuses) statusByKey.set(`${p.id}:${s.id}`, s);
  const userById = new Map(users.map((u) => [u.id, u]));
  return {
    pipelines,
    users,
    pipelineName: (id?: number | null) => (id ? pipelineById.get(id)?.name ?? `#${id}` : null),
    statusName: (pipelineId?: number | null, statusId?: number | null) => {
      if (!statusId) return null;
      // 142/143 têm nome próprio em cada funil (ex.: "VENDA GANHA", "Fechado - perdido"): usa o nome real.
      const real = statusByKey.get(`${pipelineId}:${statusId}`)?.name;
      if (real) return real;
      if (statusId === WON_STATUS_ID) return "Venda ganha";
      if (statusId === LOST_STATUS_ID) return "Venda perdida";
      return `#${statusId}`;
    },
    userName: (id?: number | null) => (id ? userById.get(id)?.name ?? `#${id}` : null),
  };
}

/** Aceita ID numérico ou nome (sem diferenciar acentos/maiúsculas). */
export async function resolvePipeline(ref: string | number): Promise<Pipeline> {
  const pipelines = await getPipelines();
  const asNum = Number(ref);
  const found = Number.isInteger(asNum)
    ? pipelines.find((p) => p.id === asNum)
    : pipelines.find((p) => norm(p.name) === norm(String(ref)));
  if (!found) {
    throw new Error(`Funil "${ref}" não encontrado. Funis: ${pipelines.map((p) => `${p.name} (${p.id})`).join(", ")}`);
  }
  return found;
}

/**
 * Resolve etapa por ID ou nome. Se o nome existir em mais de um funil, exige o funil.
 * Aceita também "ganho"/"perdido" (status especiais 142/143, presentes em todo funil).
 */
export async function resolveStatus(ref: string | number, pipelineRef?: string | number): Promise<Status> {
  const pipelines = pipelineRef !== undefined ? [await resolvePipeline(pipelineRef)] : await getPipelines();
  const asNum = Number(ref);
  const key = norm(String(ref));
  const special =
    asNum === WON_STATUS_ID || ["ganho", "venda ganha", "won"].includes(key)
      ? WON_STATUS_ID
      : asNum === LOST_STATUS_ID || ["perdido", "venda perdida", "lost"].includes(key)
        ? LOST_STATUS_ID
        : null;

  const matches: Status[] = [];
  for (const p of pipelines) {
    for (const s of p.statuses) {
      if (special ? s.id === special : Number.isInteger(asNum) ? s.id === asNum : norm(s.name) === key) {
        matches.push(s);
      }
    }
  }
  if (matches.length === 0) {
    throw new Error(`Etapa "${ref}" não encontrada${pipelineRef !== undefined ? ` no funil "${pipelineRef}"` : ""}. Use list_pipelines para ver as etapas.`);
  }
  if (matches.length > 1) {
    const where = matches.map((s) => pipelines.find((p) => p.id === s.pipelineId)?.name).join(", ");
    throw new Error(`Etapa "${ref}" existe em mais de um funil (${where}). Informe também o funil.`);
  }
  return matches[0];
}

export async function resolveUser(ref: string | number): Promise<User> {
  const users = await getUsers();
  const asNum = Number(ref);
  if (Number.isInteger(asNum)) {
    const u = users.find((x) => x.id === asNum);
    if (u) return u;
  }
  const key = norm(String(ref));
  const exact = users.filter((u) => norm(u.name) === key);
  const partial = exact.length ? exact : users.filter((u) => norm(u.name).includes(key));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(`Usuário "${ref}" é ambíguo: ${partial.map((u) => `${u.name} (${u.id})`).join(", ")}`);
  }
  throw new Error(`Usuário "${ref}" não encontrado. Use list_users.`);
}

export async function resolveLossReason(ref: string | number): Promise<{ id: number; name: string }> {
  const reasons = await getLossReasons();
  const asNum = Number(ref);
  const found = Number.isInteger(asNum)
    ? reasons.find((r) => r.id === asNum)
    : reasons.find((r) => norm(r.name) === norm(String(ref)));
  if (!found) {
    throw new Error(`Motivo de perda "${ref}" não encontrado. Motivos: ${reasons.map((r) => r.name).join(", ") || "(nenhum cadastrado)"}`);
  }
  return found;
}

export async function resolveLeadField(ref: string | number): Promise<CustomField> {
  const fields = await getLeadFields();
  const asNum = Number(ref);
  const key = norm(String(ref));
  const found = Number.isInteger(asNum)
    ? fields.find((f) => f.id === asNum)
    : fields.find((f) => norm(f.name) === key || (f.code && norm(f.code) === key));
  if (!found) throw new Error(`Campo de lead "${ref}" não encontrado. Use list_custom_fields.`);
  return found;
}

export { norm };
