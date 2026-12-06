import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { chunk, kommo, paginate, type Query } from "../kommo/client.js";
import {
  getContactFields,
  getLeadFields,
  getPipelines,
  getTaskTypes,
  getUsers,
  LOST_STATUS_ID,
  lookups,
  norm,
  resolvePipeline,
  resolveStatus,
  resolveUser,
  WON_STATUS_ID,
} from "../kommo/meta.js";
import { clean, fmtContact, fmtLeadFull, fmtLeadSummary, fmtNote, fmtTask } from "../kommo/format.js";
import { fmtTs, nowTs, parseDate, startOfDayBRT } from "../util/time.js";
import { safe } from "./helpers.js";

/** "ID ou nome": o Claude pode mandar número ou texto; resolvemos os dois. */
export const idOrName = z.union([z.number().int(), z.string().min(1)]);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/* ---------------- filtros de leads (compartilhado com relatórios) ---------------- */

export interface LeadFilterInput {
  funil?: string | number;
  etapas?: Array<string | number>;
  responsaveis?: Array<string | number>;
  apenas_abertos?: boolean;
  criado_de?: string;
  criado_ate?: string;
  atualizado_de?: string;
  atualizado_ate?: string;
  fechado_de?: string;
  fechado_ate?: string;
  texto?: string;
}

/** Traduz filtros "humanos" para a query do Kommo, resolvendo nomes em IDs. */
export async function buildLeadQuery(f: LeadFilterInput): Promise<Query> {
  const q: Query = {};
  const pipeline = f.funil !== undefined ? await resolvePipeline(f.funil) : undefined;

  let statuses: { pipelineId: number; id: number }[] = [];
  if (f.etapas?.length) {
    for (const e of f.etapas) {
      const s = await resolveStatus(e, pipeline?.id);
      statuses.push({ pipelineId: s.pipelineId, id: s.id });
    }
  } else if (f.apenas_abertos) {
    const pipes = pipeline ? [pipeline] : (await getPipelines()).filter((p) => !p.isArchive);
    statuses = pipes.flatMap((p) =>
      p.statuses
        .filter((s) => s.id !== WON_STATUS_ID && s.id !== LOST_STATUS_ID)
        .map((s) => ({ pipelineId: p.id, id: s.id })),
    );
  }
  if (statuses.length) {
    statuses.forEach((s, i) => {
      q[`filter[statuses][${i}][pipeline_id]`] = s.pipelineId;
      q[`filter[statuses][${i}][status_id]`] = s.id;
    });
  } else if (pipeline) {
    q["filter[pipeline_id][]"] = [pipeline.id];
  }

  if (f.responsaveis?.length) {
    const ids: number[] = [];
    for (const r of f.responsaveis) ids.push((await resolveUser(r)).id);
    q["filter[responsible_user_id][]"] = ids;
  }
  const range = (field: string, from?: string, to?: string) => {
    if (from) q[`filter[${field}][from]`] = parseDate(from);
    if (to) q[`filter[${field}][to]`] = parseDate(to, true);
  };
  range("created_at", f.criado_de, f.criado_ate);
  range("updated_at", f.atualizado_de, f.atualizado_ate);
  range("closed_at", f.fechado_de, f.fechado_ate);
  if (f.texto) q.query = f.texto;
  return q;
}

const leadFilterShape = {
  funil: idOrName.optional().describe("Funil (ID ou nome)."),
  etapas: z.array(idOrName).optional().describe("Etapas (ID ou nome). Se o nome existir em vários funis, informe 'funil'. Aceita 'ganho' e 'perdido'."),
  responsaveis: z.array(idOrName).optional().describe("Responsáveis (ID ou nome do usuário)."),
  apenas_abertos: z.boolean().optional().describe("true = exclui leads ganhos/perdidos (ignorado se 'etapas' for informado)."),
  criado_de: z.string().optional().describe("Criado a partir de (AAAA-MM-DD ou AAAA-MM-DDTHH:mm, horário de Brasília)."),
  criado_ate: z.string().optional().describe("Criado até (inclusive; data sem hora = fim do dia)."),
  atualizado_de: z.string().optional().describe("Atualizado a partir de."),
  atualizado_ate: z.string().optional().describe("Atualizado até."),
  fechado_de: z.string().optional().describe("Fechado (ganho/perdido) a partir de."),
  fechado_ate: z.string().optional().describe("Fechado até."),
};

/* ---------------- registro ---------------- */

export function registerReadTools(server: McpServer) {
  server.registerTool(
    "list_pipelines",
    {
      title: "Listar funis e etapas",
      description:
        "Lista os funis de vendas do Kommo com suas etapas (id, nome, ordem). Use primeiro quando precisar saber nomes/IDs de funis e etapas para filtrar leads, gerar relatórios ou mover leads. As etapas 142 (Venda ganha) e 143 (Venda perdida) existem em todos os funis.",
      inputSchema: {
        incluir_arquivados: z.boolean().optional().describe("Incluir funis arquivados (padrão: false)."),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ incluir_arquivados }) => {
      const pipelines = await getPipelines();
      return pipelines
        .filter((p) => incluir_arquivados || !p.isArchive)
        .map((p) =>
          clean({
            id: p.id,
            nome: p.name,
            principal: p.isMain || undefined,
            arquivado: p.isArchive || undefined,
            etapas: p.statuses.map((s) => ({ id: s.id, nome: s.name, ordem: s.sort })),
          }),
        );
    }),
  );

  server.registerTool(
    "list_users",
    {
      title: "Listar atendentes",
      description:
        "Lista os usuários/atendentes do Kommo (id, nome, ativo, admin). Use para descobrir o ID ou o nome exato de um responsável antes de filtrar leads e tarefas ou de atribuir leads.",
      inputSchema: {
        incluir_inativos: z.boolean().optional().describe("Incluir usuários desativados (padrão: false)."),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ incluir_inativos }) => {
      const users = await getUsers();
      return users
        .filter((u) => incluir_inativos || u.active)
        .map((u) => clean({ id: u.id, nome: u.name, ativo: u.active, admin: u.admin || undefined }));
    }),
  );

  server.registerTool(
    "list_custom_fields",
    {
      title: "Listar campos personalizados",
      description:
        "Lista os campos personalizados de leads e/ou contatos (id, nome, tipo e opções de listas). Use antes de atualizar campos com update_lead/bulk_update_leads ou para entender o que significa cada campo exibido num lead.",
      inputSchema: {
        entidade: z.enum(["leads", "contatos", "ambos"]).optional().describe("Padrão: ambos."),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ entidade = "ambos" }) => {
      const f = (list: Awaited<ReturnType<typeof getLeadFields>>) =>
        list.map((c) =>
          clean({ id: c.id, nome: c.name, tipo: c.type, codigo: c.code ?? undefined, opcoes: c.enums.map((e) => e.value) }),
        );
      return clean({
        leads: entidade !== "contatos" ? f(await getLeadFields()) : undefined,
        contatos: entidade !== "leads" ? f(await getContactFields()) : undefined,
      });
    }),
  );

  server.registerTool(
    "search_leads",
    {
      title: "Buscar leads",
      description:
        "Busca leads com filtros combináveis: funil, etapa, responsável, período de criação/atualização/fechamento, tag e texto livre (nome, telefone, e-mail etc.). Retorna lista resumida (id, nome, valor, funil, etapa, responsável, datas, tags). Use para encontrar leads e depois get_lead para detalhes. Datas em horário de Brasília.",
      inputSchema: {
        ...leadFilterShape,
        texto: z.string().optional().describe("Busca livre (nome do lead, telefone, e-mail, conteúdo de campos)."),
        tag: z.string().optional().describe("Só leads com esta tag (comparação sem acento/maiúsculas)."),
        ordenar_por: z.enum(["criado", "atualizado"]).optional().describe("Mais recentes primeiro. Padrão: atualizado."),
        max_resultados: z.number().int().min(1).max(500).optional().describe("Teto de leads retornados (padrão 50, máx. 500)."),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const max = args.max_resultados ?? 50;
      const q = await buildLeadQuery(args);
      q[args.ordenar_por === "criado" ? "order[created_at]" : "order[updated_at]"] = "desc";
      q.with = "loss_reason";
      const lk = await lookups();

      // A API v4 não filtra por tag: filtramos aqui, varrendo até 2000 leads.
      const tag = args.tag ? norm(args.tag) : null;
      const { items, truncated } = await paginate<any>("/leads", "leads", q, tag ? 2000 : max);
      const filtered = tag
        ? items.filter((l) => (l._embedded?.tags ?? []).some((t: any) => norm(t.name) === tag))
        : items;
      const leads = filtered.slice(0, max).map((l) => fmtLeadSummary(l, lk));
      return clean({
        total_retornado: leads.length,
        truncado: truncated || filtered.length > max || undefined,
        aviso: tag && truncated ? "Filtro de tag aplicado sobre os 2000 leads mais recentes; refine os filtros para cobrir tudo." : undefined,
        leads,
      });
    }),
  );

  server.registerTool(
    "get_lead",
    {
      title: "Detalhes do lead",
      description:
        "Retorna um lead completo: dados, funil/etapa, responsável, campos personalizados, tags, contatos (telefones/e-mails), notas recentes e tarefas. Use quando o usuário perguntar sobre um lead específico ou antes de alterar um lead.",
      inputSchema: {
        lead_id: z.number().int().describe("ID do lead."),
        max_notas: z.number().int().min(0).max(100).optional().describe("Quantas notas recentes trazer (padrão 20)."),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ lead_id, max_notas = 20 }) => {
      const lk = await lookups();
      const lead = await kommo.get(`/leads/${lead_id}`, { with: "contacts,loss_reason" });
      if (!lead) throw new Error(`Lead ${lead_id} não encontrado.`);

      const contactRefs: any[] = lead._embedded?.contacts ?? [];
      const [contacts, notes, tasks, taskTypes] = await Promise.all([
        contactRefs.length
          ? paginate<any>("/contacts", "contacts", { "filter[id][]": contactRefs.map((c) => c.id) }, 50)
          : Promise.resolve({ items: [] as any[], truncated: false }),
        max_notas > 0
          ? paginate<any>(`/leads/${lead_id}/notes`, "notes", { "order[id]": "desc" }, max_notas)
          : Promise.resolve({ items: [] as any[], truncated: false }),
        paginate<any>("/tasks", "tasks", { "filter[entity_type]": "leads", "filter[entity_id][]": [lead_id], "order[complete_till]": "desc" }, 30),
        getTaskTypes(),
      ]);
      const mainId = contactRefs.find((c) => c.is_main)?.id;
      const tt = new Map(taskTypes.map((t) => [t.id, t.name]));
      return clean({
        ...fmtLeadFull(lead, lk),
        contatos: contacts.items.map((c) => ({ ...fmtContact(c), principal: c.id === mainId || undefined })),
        notas: notes.items.map((n) => fmtNote(n, lk)),
        tarefas: tasks.items.map((t) => fmtTask(t, lk, tt)),
      });
    }),
  );

  server.registerTool(
    "get_lead_events",
    {
      title: "Histórico do lead",
      description:
        "Histórico de eventos de um lead em ordem cronológica: mudanças de etapa (com tempo em cada etapa), mensagens recebidas/enviadas no chat, troca de responsável, ligações, tags e alterações de valor. Use para entender a jornada do lead ou quanto tempo ele ficou parado. Observação: a API de eventos informa que houve mensagem e por qual canal, mas não traz o texto da conversa.",
      inputSchema: {
        lead_id: z.number().int().describe("ID do lead."),
        categorias: z
          .array(z.enum(["etapas", "mensagens", "responsavel", "ligacoes", "tags", "valor", "criacao", "notas", "campos"]))
          .optional()
          .describe("Tipos de evento. Padrão: etapas, mensagens, responsavel, criacao."),
        desde: z.string().optional().describe("Só eventos a partir desta data (AAAA-MM-DD)."),
        max_eventos: z.number().int().min(1).max(500).optional().describe("Teto de eventos (padrão 100)."),
      },
      annotations: READ_ONLY,
    },
    safe(async ({ lead_id, categorias, desde, max_eventos = 100 }) => {
      const lk = await lookups();
      const cats = categorias?.length ? categorias : ["etapas", "mensagens", "responsavel", "criacao"];
      const types = [...new Set(cats.flatMap((c) => EVENT_CATEGORIES[c]))];
      const q: Query = {
        "filter[entity]": "lead",
        "filter[entity_id]": lead_id,
        "filter[type]": types.join(","),
      };
      if (desde) q["filter[created_at][from]"] = parseDate(desde);
      const { items, truncated } = await paginate<any>("/events", "events", q, max_eventos, 100);
      items.sort((a, b) => a.created_at - b.created_at);

      // Tempo em cada etapa: diferença entre mudanças de etapa consecutivas.
      let lastStatusChange: number | null = null;
      const eventos = items.map((e) => {
        const out = fmtEvent(e, lk);
        if (e.type === "lead_status_changed") {
          if (lastStatusChange) out.horas_na_etapa_anterior = Math.round(((e.created_at - lastStatusChange) / 3600) * 10) / 10;
          lastStatusChange = e.created_at;
        }
        return out;
      });
      return clean({ lead_id, total: eventos.length, truncado: truncated || undefined, eventos });
    }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "Listar tarefas",
      description:
        "Lista tarefas do Kommo filtrando por responsável, status (abertas/concluídas) e prazo (atrasadas, hoje, amanhã, próximos 7 dias ou intervalo). Mostra o lead ligado a cada tarefa. Use para cobrar follow-ups, ver a agenda de um atendente ou achar tarefas atrasadas.",
      inputSchema: {
        responsaveis: z.array(idOrName).optional().describe("Responsáveis (ID ou nome)."),
        status: z.enum(["abertas", "concluidas", "todas"]).optional().describe("Padrão: abertas."),
        prazo: z
          .enum(["atrasadas", "hoje", "amanha", "proximos_7_dias", "todas"])
          .optional()
          .describe("Filtro rápido de prazo. Padrão: todas."),
        prazo_de: z.string().optional().describe("Prazo a partir de (AAAA-MM-DD). Combina com prazo_ate."),
        prazo_ate: z.string().optional().describe("Prazo até (AAAA-MM-DD, inclusive)."),
        lead_id: z.number().int().optional().describe("Só tarefas deste lead."),
        max_resultados: z.number().int().min(1).max(500).optional().describe("Teto (padrão 100)."),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const max = args.max_resultados ?? 100;
      const status = args.status ?? "abertas";
      const q: Query = { "order[complete_till]": "asc" };
      if (status !== "todas") q["filter[is_completed]"] = status === "concluidas" ? 1 : 0;
      if (args.responsaveis?.length) {
        const ids: number[] = [];
        for (const r of args.responsaveis) ids.push((await resolveUser(r)).id);
        q["filter[responsible_user_id][]"] = ids;
      }
      if (args.lead_id) {
        q["filter[entity_type]"] = "leads";
        q["filter[entity_id][]"] = [args.lead_id];
      }

      // Prazo é filtrado aqui (a API de tarefas não filtra por complete_till).
      const now = nowTs();
      const today = startOfDayBRT(now);
      let from: number | null = null;
      let to: number | null = null;
      switch (args.prazo) {
        case "atrasadas": to = now; break;
        case "hoje": from = today; to = today + 86400 - 1; break;
        case "amanha": from = today + 86400; to = today + 2 * 86400 - 1; break;
        case "proximos_7_dias": from = now; to = today + 8 * 86400 - 1; break;
      }
      if (args.prazo_de) from = parseDate(args.prazo_de);
      if (args.prazo_ate) to = parseDate(args.prazo_ate, true);
      const needsLocalFilter = from !== null || to !== null;

      const { items, truncated } = await paginate<any>("/tasks", "tasks", q, needsLocalFilter ? 2000 : max);
      const filtered = items.filter(
        (t) => (from === null || t.complete_till >= from) && (to === null || t.complete_till <= to),
      );
      const tasks = filtered.slice(0, max);

      // Nomes dos leads ligados às tarefas (uma chamada a cada 250 leads)
      const leadIds = [...new Set(tasks.filter((t) => t.entity_type === "leads").map((t) => t.entity_id))];
      const leadNames = new Map<number, string>();
      for (const ids of chunk(leadIds, 250)) {
        const { items: ls } = await paginate<any>("/leads", "leads", { "filter[id][]": ids }, 250);
        ls.forEach((l) => leadNames.set(l.id, l.name));
      }
      const [lk, taskTypes] = await Promise.all([lookups(), getTaskTypes()]);
      const tt = new Map(taskTypes.map((t) => [t.id, t.name]));
      return clean({
        agora: fmtTs(now),
        total_retornado: tasks.length,
        truncado: truncated || filtered.length > max || undefined,
        tarefas: tasks.map((t) => ({ ...fmtTask(t, lk, tt, leadNames), atrasada: !t.is_completed && t.complete_till < now ? true : undefined })),
      });
    }),
  );
}

/* ---------------- eventos ---------------- */

export const EVENT_CATEGORIES: Record<string, string[]> = {
  etapas: ["lead_status_changed"],
  mensagens: ["incoming_chat_message", "outgoing_chat_message"],
  responsavel: ["entity_responsible_changed"],
  ligacoes: ["incoming_call", "outgoing_call"],
  tags: ["entity_tag_added", "entity_tag_deleted"],
  valor: ["sale_field_changed"],
  criacao: ["lead_added", "lead_restored", "lead_deleted"],
  notas: ["common_note_added"],
  campos: ["custom_field_value_changed"],
};

const EVENT_LABELS: Record<string, string> = {
  lead_status_changed: "mudança de etapa",
  incoming_chat_message: "mensagem recebida",
  outgoing_chat_message: "mensagem enviada",
  entity_responsible_changed: "troca de responsável",
  incoming_call: "ligação recebida",
  outgoing_call: "ligação feita",
  entity_tag_added: "tag adicionada",
  entity_tag_deleted: "tag removida",
  sale_field_changed: "valor alterado",
  lead_added: "lead criado",
  lead_restored: "lead restaurado",
  lead_deleted: "lead excluído",
  common_note_added: "nota adicionada",
  custom_field_value_changed: "campo alterado",
};

function fmtEvent(e: any, lk: Awaited<ReturnType<typeof lookups>>): Record<string, any> {
  const before = e.value_before?.[0] ?? {};
  const after = e.value_after?.[0] ?? {};
  let detalhe: unknown;
  switch (e.type) {
    case "lead_status_changed": {
      const b = before.lead_status;
      const a = after.lead_status;
      const bName = b ? `${lk.statusName(b.pipeline_id, b.id)}` : "?";
      const aName = a ? `${lk.statusName(a.pipeline_id, a.id)}` : "?";
      const pipeChange = b && a && b.pipeline_id !== a.pipeline_id;
      detalhe = pipeChange
        ? `${lk.pipelineName(b.pipeline_id)} / ${bName} → ${lk.pipelineName(a.pipeline_id)} / ${aName}`
        : `${bName} → ${aName}${a ? ` (${lk.pipelineName(a.pipeline_id)})` : ""}`;
      break;
    }
    case "entity_responsible_changed":
      detalhe = `${lk.userName(before.responsible_user?.id) ?? "?"} → ${lk.userName(after.responsible_user?.id) ?? "?"}`;
      break;
    case "incoming_chat_message":
    case "outgoing_chat_message":
      detalhe = after.message ? `canal: ${after.message.origin ?? "?"}` : undefined;
      break;
    case "entity_tag_added":
    case "entity_tag_deleted":
      detalhe = (after.tag ?? before.tag)?.name;
      break;
    case "sale_field_changed":
      detalhe = `${before.sale_field_value?.sale ?? "?"} → ${after.sale_field_value?.sale ?? "?"}`;
      break;
    case "custom_field_value_changed":
      detalhe = after.custom_field_value?.text ?? after.custom_field_value ?? undefined;
      break;
  }
  return clean({
    em: fmtTs(e.created_at),
    tipo: EVENT_LABELS[e.type] ?? e.type,
    detalhe,
    por: e.created_by ? lk.userName(e.created_by) ?? undefined : undefined,
  });
}
