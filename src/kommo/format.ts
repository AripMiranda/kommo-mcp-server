import { config } from "../config.js";
import { fmtTs } from "../util/time.js";
import { lookups } from "./meta.js";

/**
 * Formatação "enxuta": só os campos úteis, nomes no lugar de IDs e datas em Brasília.
 * Por quê: a resposta crua do Kommo traz _links, account_id, campos nulos etc.; isso
 * multiplica o consumo de contexto do Claude sem acrescentar informação.
 */

type L = Awaited<ReturnType<typeof lookups>>;

/** custom_fields_values -> { "Nome do campo": valor | [valores] } */
export function fmtCustomFields(cfv: any[] | null | undefined): Record<string, unknown> | undefined {
  if (!cfv?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const f of cfv) {
    const vals = (f.values ?? []).map((v: any) => {
      if (f.field_type === "date" || f.field_type === "date_time" || f.field_type === "birthday") {
        return typeof v.value === "number" ? fmtTs(v.value) : v.value;
      }
      return v.value;
    });
    out[f.field_name ?? f.field_code ?? String(f.field_id)] = vals.length === 1 ? vals[0] : vals;
  }
  return out;
}

export function fmtTags(lead: any): string[] | undefined {
  const tags = (lead?._embedded?.tags ?? []).map((t: any) => t.name);
  return tags.length ? tags : undefined;
}

/** Versão resumida para listagens. */
export function fmtLeadSummary(lead: any, lk: L) {
  return clean({
    id: lead.id,
    nome: lead.name,
    valor: lead.price || undefined,
    funil: lk.pipelineName(lead.pipeline_id),
    etapa: lk.statusName(lead.pipeline_id, lead.status_id),
    responsavel: lk.userName(lead.responsible_user_id),
    criado_em: fmtTs(lead.created_at),
    atualizado_em: fmtTs(lead.updated_at),
    fechado_em: fmtTs(lead.closed_at) ?? undefined,
    tags: fmtTags(lead),
  });
}

/** Versão completa (get_lead). */
export function fmtLeadFull(lead: any, lk: L) {
  return clean({
    ...fmtLeadSummary(lead, lk),
    ids: { funil: lead.pipeline_id, etapa: lead.status_id, responsavel: lead.responsible_user_id },
    criado_por: lk.userName(lead.created_by) ?? undefined,
    motivo_perda: lead._embedded?.loss_reason?.[0]?.name ?? undefined,
    proxima_tarefa_em: fmtTs(lead.closest_task_at) ?? undefined,
    campos: fmtCustomFields(lead.custom_fields_values),
    link: `https://${config.kommoSubdomain}.kommo.com/leads/detail/${lead.id}`,
  });
}

export function fmtContact(c: any) {
  const cf = c.custom_fields_values ?? [];
  const pick = (code: string) =>
    cf
      .filter((f: any) => f.field_code === code)
      .flatMap((f: any) => (f.values ?? []).map((v: any) => v.value));
  const others = fmtCustomFields(cf.filter((f: any) => f.field_code !== "PHONE" && f.field_code !== "EMAIL"));
  return clean({
    id: c.id,
    nome: c.name,
    telefones: pick("PHONE"),
    emails: pick("EMAIL"),
    campos: others,
  });
}

export function fmtNote(n: any, lk: L) {
  const p = n.params ?? {};
  let conteudo: unknown = p.text;
  if (conteudo === undefined) {
    if (n.note_type === "call_in" || n.note_type === "call_out") {
      conteudo = clean({ telefone: p.phone, duracao_s: p.duration, resultado: p.call_result, link: p.link });
    } else if (Object.keys(p).length) {
      conteudo = p;
    }
  }
  return clean({
    id: n.id,
    tipo: NOTE_TYPES[n.note_type] ?? n.note_type,
    em: fmtTs(n.created_at),
    autor: lk.userName(n.created_by) ?? undefined,
    conteudo,
  });
}

const NOTE_TYPES: Record<string, string> = {
  common: "nota",
  call_in: "ligação recebida",
  call_out: "ligação feita",
  service_message: "mensagem do sistema",
  extended_service_message: "mensagem do sistema",
  sms_in: "SMS recebido",
  sms_out: "SMS enviado",
  message_cashier: "pagamento",
  geolocation: "localização",
  attachment: "anexo",
};

export function fmtTask(t: any, lk: L, taskTypes: Map<number, string>, leadNames?: Map<number, string>) {
  return clean({
    id: t.id,
    texto: t.text,
    tipo: taskTypes.get(t.task_type_id) ?? `#${t.task_type_id}`,
    prazo: fmtTs(t.complete_till),
    concluida: t.is_completed,
    resultado: t.result?.text || undefined,
    responsavel: lk.userName(t.responsible_user_id),
    lead_id: t.entity_type === "leads" ? t.entity_id : undefined,
    lead_nome: t.entity_type === "leads" ? leadNames?.get(t.entity_id) : undefined,
    entidade: t.entity_type !== "leads" ? `${t.entity_type}#${t.entity_id}` : undefined,
    criada_em: fmtTs(t.created_at),
  });
}

/** Remove chaves undefined/null e arrays vazios para economizar tokens. */
export function clean<T extends Record<string, any>>(o: T): T {
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) delete o[k];
  }
  return o;
}
