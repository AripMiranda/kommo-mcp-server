import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { kommo, paginate } from "../kommo/client.js";
import {
  getTaskTypes,
  lookups,
  norm,
  resolveLeadField,
  resolveLossReason,
  resolveStatus,
  resolveUser,
  type CustomField,
  LOST_STATUS_ID,
} from "../kommo/meta.js";
import { clean, fmtCustomFields } from "../kommo/format.js";
import { fmtTs, parseDate } from "../util/time.js";
import { logWrite } from "../util/writeLog.js";
import { fail, ok } from "./helpers.js";
import { idOrName } from "./read.js";

/**
 * Segurança nas escritas:
 * - Sempre lemos o lead antes ("antes"), aplicamos, relemos ("depois") e gravamos os dois em logs/writes.log.
 * - Annotations MCP (destructiveHint) fazem o Claude.ai pedir confirmação ao usuário antes de executar.
 * - Em massa: dry_run=true por padrão e teto de 50 leads por chamada.
 * - Nada é excluído: não existe tool de delete de propósito.
 */

const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;
const MAX_BULK = 50;

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()])), z.null()]);

const changeShape = {
  funil: idOrName.optional().describe("Funil de destino (ID ou nome). Só necessário para mudar de funil; senão usa o funil atual do lead."),
  etapa: idOrName.optional().describe("Nova etapa (ID ou nome). Aceita 'ganho' e 'perdido'."),
  motivo_perda: idOrName.optional().describe("Motivo de perda (ID ou nome), usado quando etapa = perdido."),
  responsavel: idOrName.optional().describe("Novo responsável (ID ou nome)."),
  valor: z.number().min(0).optional().describe("Novo valor (R$) do lead."),
  campos: z
    .array(z.object({ campo: idOrName.describe("Campo (ID, nome ou código)."), valor: fieldValue.describe("Novo valor. Listas: nome da opção (ou array em multisseleção). Datas: AAAA-MM-DD. null limpa o campo.") }))
    .optional()
    .describe("Campos personalizados a alterar. Veja list_custom_fields."),
  tags_adicionar: z.array(z.string().min(1)).optional().describe("Tags a adicionar."),
  tags_remover: z.array(z.string().min(1)).optional().describe("Tags a remover."),
};

type Change = {
  funil?: string | number;
  etapa?: string | number;
  motivo_perda?: string | number;
  responsavel?: string | number;
  valor?: number;
  campos?: { campo: string | number; valor: unknown }[];
  tags_adicionar?: string[];
  tags_remover?: string[];
};

/** Resolve nomes uma vez (vale para todos os leads de um bulk). */
async function resolveChange(c: Change) {
  const user = c.responsavel !== undefined ? await resolveUser(c.responsavel) : undefined;
  const lossReason = c.motivo_perda !== undefined ? await resolveLossReason(c.motivo_perda) : undefined;
  const fields: { field: CustomField; raw: unknown; payload: any }[] = [];
  for (const f of c.campos ?? []) {
    const field = await resolveLeadField(f.campo);
    fields.push({ field, raw: f.valor, payload: toFieldPayload(field, f.valor) });
  }
  return { user, lossReason, fields };
}

/** Converte valor "humano" no formato custom_fields_values do Kommo. */
function toFieldPayload(field: CustomField, raw: unknown) {
  if (raw === null) return { field_id: field.id, values: null };
  const list = Array.isArray(raw) ? raw : [raw];
  const enumId = (v: unknown) => {
    const e = field.enums.find((x) => x.id === Number(v) || norm(x.value) === norm(String(v)));
    if (!e) throw new Error(`Opção "${v}" inválida para o campo "${field.name}". Opções: ${field.enums.map((x) => x.value).join(", ")}`);
    return { enum_id: e.id };
  };
  switch (field.type) {
    case "select":
    case "radiobutton":
    case "multiselect":
      if (field.type !== "multiselect" && list.length > 1) throw new Error(`O campo "${field.name}" aceita só uma opção.`);
      return { field_id: field.id, values: list.map(enumId) };
    case "checkbox":
      return { field_id: field.id, values: [{ value: raw === true || norm(String(raw)) === "true" || norm(String(raw)) === "sim" }] };
    case "numeric":
    case "price":
      if (Number.isNaN(Number(raw))) throw new Error(`O campo "${field.name}" é numérico.`);
      return { field_id: field.id, values: [{ value: Number(raw) }] };
    case "date":
    case "date_time":
    case "birthday":
      return { field_id: field.id, values: [{ value: typeof raw === "number" ? raw : parseDate(String(raw)) }] };
    default:
      return { field_id: field.id, values: list.map((v) => ({ value: String(v) })) };
  }
}

type Lk = Awaited<ReturnType<typeof lookups>>;

/** Recorte do lead usado em antes/depois (só o que pode mudar). */
function snapshot(lead: any, lk: Lk, fieldIds: number[]) {
  const cf = (lead.custom_fields_values ?? []).filter((f: any) => fieldIds.includes(f.field_id));
  return clean({
    nome: lead.name,
    valor: lead.price,
    funil: lk.pipelineName(lead.pipeline_id),
    etapa: lk.statusName(lead.pipeline_id, lead.status_id),
    motivo_perda: lead._embedded?.loss_reason?.[0]?.name ?? lead.loss_reason_id ?? undefined,
    responsavel: lk.userName(lead.responsible_user_id),
    tags: (lead._embedded?.tags ?? []).map((t: any) => t.name),
    campos: fieldIds.length ? fmtCustomFields(cf) ?? {} : undefined,
  });
}

/**
 * Monta o PATCH de um lead e a prévia do "depois".
 * Retorna patch=null se nada mudaria (evita escrita inútil e poluição do histórico do lead).
 */
async function planLead(lead: any, c: Change, r: Awaited<ReturnType<typeof resolveChange>>, lk: Lk) {
  const patch: any = { id: lead.id };
  const preview: any = {};

  if (c.etapa !== undefined) {
    const status = await resolveStatus(c.etapa, c.funil ?? lead.pipeline_id);
    if (status.id !== lead.status_id || status.pipelineId !== lead.pipeline_id) {
      patch.status_id = status.id;
      patch.pipeline_id = status.pipelineId; // obrigatório junto com 142/143 e ao trocar de funil
      preview.funil = lk.pipelineName(status.pipelineId);
      preview.etapa = lk.statusName(status.pipelineId, status.id);
    }
    if (r.lossReason) {
      if (status.id !== LOST_STATUS_ID) throw new Error("motivo_perda só pode ser usado com etapa = perdido.");
      patch.loss_reason_id = r.lossReason.id;
      preview.motivo_perda = r.lossReason.name;
    }
  } else if (c.funil !== undefined) {
    throw new Error("Para mudar de funil, informe também a etapa de destino.");
  } else if (r.lossReason) {
    if (lead.status_id !== LOST_STATUS_ID) throw new Error("motivo_perda só se aplica a lead perdido (informe etapa = perdido).");
    patch.loss_reason_id = r.lossReason.id;
    preview.motivo_perda = r.lossReason.name;
  }

  if (r.user && r.user.id !== lead.responsible_user_id) {
    patch.responsible_user_id = r.user.id;
    preview.responsavel = r.user.name;
  }
  if (c.valor !== undefined && c.valor !== lead.price) {
    patch.price = c.valor;
    preview.valor = c.valor;
  }

  if (r.fields.length) {
    const current = fmtCustomFields(lead.custom_fields_values) ?? {};
    const changed = r.fields.filter(({ field, raw }) => JSON.stringify(current[field.name] ?? null) !== JSON.stringify(raw));
    if (changed.length) {
      patch.custom_fields_values = changed.map((f) => f.payload);
      preview.campos = Object.fromEntries(changed.map((f) => [f.field.name, f.raw]));
    }
  }

  const tags: string[] = (lead._embedded?.tags ?? []).map((t: any) => t.name);
  const has = (t: string) => tags.some((x) => norm(x) === norm(t));
  const add = (c.tags_adicionar ?? []).filter((t) => !has(t));
  const del = (c.tags_remover ?? []).filter((t) => has(t));
  if (add.length) patch.tags_to_add = add.map((name) => ({ name }));
  if (del.length) {
    // remove pela tag existente (mesmo nome com acentuação/maiúsculas do Kommo)
    patch.tags_to_delete = del.map((t) => ({ name: tags.find((x) => norm(x) === norm(t))! }));
  }
  if (add.length || del.length) {
    preview.tags = [...tags.filter((x) => !del.some((d) => norm(d) === norm(x))), ...add];
  }

  return { patch: Object.keys(patch).length > 1 ? patch : null, preview };
}

async function fetchLeads(ids: number[]) {
  const { items } = await paginate<any>("/leads", "leads", { "filter[id][]": ids, with: "loss_reason" }, ids.length);
  return new Map(items.map((l) => [l.id, l]));
}

function hasAnyChange(c: Change) {
  return (
    c.etapa !== undefined || c.funil !== undefined || c.motivo_perda !== undefined || c.responsavel !== undefined ||
    c.valor !== undefined || (c.campos?.length ?? 0) > 0 || (c.tags_adicionar?.length ?? 0) > 0 || (c.tags_remover?.length ?? 0) > 0
  );
}

export function registerWriteTools(server: McpServer) {
  /* ------------------------------------------------------------------ */
  server.registerTool(
    "update_lead",
    {
      title: "Atualizar lead",
      description:
        "ALTERA um lead no Kommo: etapa/funil (inclui marcar ganho ou perdido com motivo), responsável, valor, campos personalizados e tags (adicionar/remover). Use só quando o usuário pedir explicitamente uma alteração em UM lead. Retorna antes/depois e registra em log. Para vários leads, use bulk_update_leads.",
      inputSchema: { lead_id: z.number().int().describe("ID do lead."), ...changeShape },
      annotations: WRITE,
    },
    async (args) => {
      const ids = [args.lead_id];
      try {
        if (!hasAnyChange(args)) throw new Error("Nenhuma alteração informada.");
        const [lk, r] = await Promise.all([lookups(), resolveChange(args)]);
        const beforeLead = (await fetchLeads(ids)).get(args.lead_id);
        if (!beforeLead) throw new Error(`Lead ${args.lead_id} não encontrado.`);
        const fieldIds = r.fields.map((f) => f.field.id);
        const { patch } = await planLead(beforeLead, args, r, lk);
        const before = snapshot(beforeLead, lk, fieldIds);
        if (!patch) return ok({ lead_id: args.lead_id, alterado: false, motivo: "O lead já está com esses valores.", atual: before });

        await kommo.patch(`/leads/${args.lead_id}`, patch);
        const afterLead = (await fetchLeads(ids)).get(args.lead_id);
        const after = afterLead ? snapshot(afterLead, lk, fieldIds) : undefined;
        await logWrite({ tool: "update_lead", ids, before, after, request: patch, ok: true });
        return ok({ lead_id: args.lead_id, alterado: true, antes: before, depois: after });
      } catch (err) {
        await logWrite({ tool: "update_lead", ids, request: args, ok: false, error: (err as Error).message });
        return fail(err);
      }
    },
  );

  /* ------------------------------------------------------------------ */
  server.registerTool(
    "bulk_update_leads",
    {
      title: "Atualizar leads em massa",
      description:
        `Aplica a MESMA alteração (etapa, responsável, valor, campos, tags) em até ${MAX_BULK} leads. Por padrão roda em modo simulação (dry_run=true) e só mostra o que mudaria em cada lead, sem gravar nada. Fluxo obrigatório: 1) chame com dry_run=true; 2) mostre o resumo ao usuário e peça confirmação; 3) só então chame de novo com dry_run=false e os mesmos parâmetros. Para mais de ${MAX_BULK} leads, divida em lotes.`,
      inputSchema: {
        lead_ids: z.array(z.number().int()).min(1).max(MAX_BULK).describe(`IDs dos leads (máx. ${MAX_BULK}).`),
        ...changeShape,
        dry_run: z.boolean().default(true).describe("true (padrão) = só simula. false = grava de verdade."),
      },
      annotations: WRITE,
    },
    async (args) => {
      const ids = [...new Set(args.lead_ids)];
      const dryRun = args.dry_run !== false;
      try {
        if (ids.length > MAX_BULK) throw new Error(`Máximo de ${MAX_BULK} leads por chamada.`);
        if (!hasAnyChange(args)) throw new Error("Nenhuma alteração informada.");
        const [lk, r] = await Promise.all([lookups(), resolveChange(args)]);
        const leads = await fetchLeads(ids);
        const fieldIds = r.fields.map((f) => f.field.id);

        const plans: { lead: any; patch: any; preview: any }[] = [];
        const semMudanca: number[] = [];
        const erros: { id: number; erro: string }[] = [];
        for (const id of ids) {
          const lead = leads.get(id);
          if (!lead) {
            erros.push({ id, erro: "não encontrado" });
            continue;
          }
          try {
            const { patch, preview } = await planLead(lead, args, r, lk);
            if (patch) plans.push({ lead, patch, preview });
            else semMudanca.push(id);
          } catch (e) {
            erros.push({ id, erro: (e as Error).message });
          }
        }

        const resumo = plans.map((p) => ({ id: p.lead.id, nome: p.lead.name, antes: snapshot(p.lead, lk, fieldIds), mudaria_para: p.preview }));
        if (dryRun) {
          return ok(
            clean({
              dry_run: true,
              mudariam: plans.length,
              sem_mudanca: semMudanca,
              erros,
              leads: resumo,
              proximo_passo:
                plans.length > 0
                  ? "Nada foi gravado. Mostre este resumo ao usuário e, se ele confirmar, chame de novo com os mesmos parâmetros e dry_run=false."
                  : "Nenhum lead seria alterado.",
            }),
          );
        }

        if (!plans.length) return ok(clean({ dry_run: false, alterados: 0, sem_mudanca: semMudanca, erros }));

        // Uma única requisição PATCH /leads com todos os leads (a API aceita até 250 por lote).
        await kommo.patch("/leads", plans.map((p) => p.patch));
        const changedIds = plans.map((p) => p.lead.id);
        const after = await fetchLeads(changedIds);
        const result = plans.map((p) => ({
          id: p.lead.id,
          nome: p.lead.name,
          antes: snapshot(p.lead, lk, fieldIds),
          depois: after.get(p.lead.id) ? snapshot(after.get(p.lead.id), lk, fieldIds) : undefined,
        }));
        await logWrite({
          tool: "bulk_update_leads",
          ids: changedIds,
          before: result.map((x) => ({ id: x.id, ...x.antes })),
          after: result.map((x) => ({ id: x.id, ...x.depois })),
          request: plans.map((p) => p.patch),
          ok: true,
        });
        return ok(clean({ dry_run: false, alterados: result.length, sem_mudanca: semMudanca, erros, leads: result }));
      } catch (err) {
        if (!dryRun) {
          await logWrite({ tool: "bulk_update_leads", ids, request: args, ok: false, error: (err as Error).message });
        }
        return fail(err);
      }
    },
  );

  /* ------------------------------------------------------------------ */
  server.registerTool(
    "create_task",
    {
      title: "Criar tarefa",
      description:
        "CRIA uma tarefa ligada a um lead (ex.: retornar contato, enviar orçamento). Use quando o usuário pedir para agendar um follow-up ou lembrete. Se o responsável não for informado, usa o responsável do lead. Prazo em horário de Brasília; só a data = 23:59 daquele dia.",
      inputSchema: {
        lead_id: z.number().int().describe("ID do lead."),
        texto: z.string().min(1).max(2000).describe("Descrição da tarefa."),
        prazo: z.string().describe("Prazo: AAAA-MM-DD ou AAAA-MM-DDTHH:mm (Brasília)."),
        responsavel: idOrName.optional().describe("Responsável (ID ou nome). Padrão: responsável do lead."),
        tipo: idOrName.optional().describe("Tipo de tarefa (ID ou nome, ex.: Follow-up, Reunião). Padrão: Follow-up."),
      },
      annotations: { ...WRITE, destructiveHint: false },
    },
    async (args) => {
      const ids = [args.lead_id];
      try {
        const lead = (await fetchLeads(ids)).get(args.lead_id);
        if (!lead) throw new Error(`Lead ${args.lead_id} não encontrado.`);
        const user = args.responsavel !== undefined ? await resolveUser(args.responsavel) : undefined;
        const types = await getTaskTypes();
        let typeId = 1;
        if (args.tipo !== undefined) {
          const t = types.find((x) => x.id === Number(args.tipo) || norm(x.name) === norm(String(args.tipo)));
          if (!t) throw new Error(`Tipo de tarefa "${args.tipo}" não encontrado. Tipos: ${types.map((x) => x.name).join(", ")}`);
          typeId = t.id;
        }
        const completeTill = parseDate(args.prazo, true);
        const body = [
          {
            text: args.texto,
            complete_till: completeTill,
            entity_id: args.lead_id,
            entity_type: "leads",
            responsible_user_id: user?.id ?? lead.responsible_user_id,
            task_type_id: typeId,
          },
        ];
        const res = await kommo.post("/tasks", body);
        const taskId = res?._embedded?.tasks?.[0]?.id;
        const lk = await lookups();
        const after = {
          tarefa_id: taskId,
          lead_id: args.lead_id,
          lead_nome: lead.name,
          texto: args.texto,
          prazo: fmtTs(completeTill),
          responsavel: lk.userName(body[0].responsible_user_id),
          tipo: types.find((t) => t.id === typeId)?.name,
        };
        await logWrite({ tool: "create_task", ids: [args.lead_id, ...(taskId ? [taskId] : [])], before: null, after, request: body, ok: true });
        return ok({ criada: true, ...after });
      } catch (err) {
        await logWrite({ tool: "create_task", ids, request: args, ok: false, error: (err as Error).message });
        return fail(err);
      }
    },
  );

  /* ------------------------------------------------------------------ */
  server.registerTool(
    "add_note",
    {
      title: "Adicionar nota",
      description:
        "ADICIONA uma nota de texto ao lead (aparece no histórico do card). Use para registrar resumos de conversa, combinados com o cliente ou observações pedidas pelo usuário.",
      inputSchema: {
        lead_id: z.number().int().describe("ID do lead."),
        texto: z.string().min(1).max(10000).describe("Texto da nota."),
      },
      annotations: { ...WRITE, destructiveHint: false },
    },
    async (args) => {
      const ids = [args.lead_id];
      try {
        const lead = (await fetchLeads(ids)).get(args.lead_id);
        if (!lead) throw new Error(`Lead ${args.lead_id} não encontrado.`);
        const body = [{ note_type: "common", params: { text: args.texto } }];
        const res = await kommo.post(`/leads/${args.lead_id}/notes`, body);
        const noteId = res?._embedded?.notes?.[0]?.id;
        const after = { nota_id: noteId, lead_id: args.lead_id, lead_nome: lead.name, texto: args.texto };
        await logWrite({ tool: "add_note", ids: [args.lead_id, ...(noteId ? [noteId] : [])], before: null, after, request: body, ok: true });
        return ok({ criada: true, ...after });
      } catch (err) {
        await logWrite({ tool: "add_note", ids, request: args, ok: false, error: (err as Error).message });
        return fail(err);
      }
    },
  );
}
