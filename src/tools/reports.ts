import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { chunk, paginate, type Query } from "../kommo/client.js";
import { getPipelines, LOST_STATUS_ID, lookups, resolvePipeline, WON_STATUS_ID } from "../kommo/meta.js";
import { clean } from "../kommo/format.js";
import { fmtTs, hoursBetween, nowTs, parseDate } from "../util/time.js";
import { safe } from "./helpers.js";
import { buildLeadQuery, idOrName } from "./read.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/** Período padrão: últimos 30 dias. */
function period(de?: string, ate?: string) {
  const to = ate ? parseDate(ate, true) : nowTs();
  const from = de ? parseDate(de) : to - 30 * 86400;
  if (from > to) throw new Error("Data inicial maior que a final.");
  return { from, to };
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);

export function registerReportTools(server: McpServer) {
  /* ------------------------------------------------------------------ */
  server.registerTool(
    "leads_stalled",
    {
      title: "Leads parados na etapa",
      description:
        "Encontra leads abertos que estão há mais de N horas na etapa atual. O tempo é calculado pelo último evento de entrada na etapa (histórico de mudanças de etapa); se o lead nunca mudou de etapa, conta desde a criação. Use para cobrar atendentes, achar gargalos e priorizar follow-up. Pode levar alguns segundos com muitos leads.",
      inputSchema: {
        horas: z.number().positive().describe("Mínimo de horas na etapa atual (ex.: 24, 48, 72)."),
        funil: idOrName.optional().describe("Funil (ID ou nome). Padrão: todos os não arquivados."),
        etapas: z.array(idOrName).optional().describe("Restringe a estas etapas (ID ou nome)."),
        responsaveis: z.array(idOrName).optional().describe("Restringe a estes responsáveis (ID ou nome)."),
        max_leads_analisados: z.number().int().min(1).max(2000).optional().describe("Quantos leads abertos analisar (padrão 500)."),
        max_resultados: z.number().int().min(1).max(500).optional().describe("Teto da lista retornada (padrão 100); o resumo considera todos."),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const now = nowTs();
      const minSeconds = args.horas * 3600;
      const q = await buildLeadQuery({ funil: args.funil, etapas: args.etapas, responsaveis: args.responsaveis, apenas_abertos: true });
      const { items: leads, truncated } = await paginate<any>("/leads", "leads", q, args.max_leads_analisados ?? 500);

      // Lead criado há menos de N horas não pode estar parado há N horas: dispensa consulta de eventos.
      const candidates = leads.filter((l) => now - l.created_at >= minSeconds);

      // Agrupa por etapa atual e busca só os eventos de ENTRADA nessa etapa (filtro value_after),
      // em blocos de 10 leads (limite de IDs do filtro de eventos). Isso evita baixar o histórico inteiro.
      const groups = new Map<string, any[]>();
      for (const l of candidates) {
        const k = `${l.pipeline_id}:${l.status_id}`;
        groups.set(k, [...(groups.get(k) ?? []), l]);
      }
      const enteredAt = new Map<number, number>();
      for (const [key, group] of groups) {
        const [pipelineId, statusId] = key.split(":").map(Number);
        for (const ids of chunk(group.map((l) => l.id), 10)) {
          const { items: events } = await paginate<any>(
            "/events",
            "events",
            {
              "filter[type]": "lead_status_changed",
              "filter[entity]": "lead",
              "filter[entity_id]": ids.join(","),
              "filter[value_after][leads_statuses][0][pipeline_id]": pipelineId,
              "filter[value_after][leads_statuses][0][status_id]": statusId,
            },
            500,
            100,
          );
          for (const e of events) {
            enteredAt.set(e.entity_id, Math.max(enteredAt.get(e.entity_id) ?? 0, e.created_at));
          }
        }
      }

      const lk = await lookups();
      const stalled = candidates
        .map((l) => {
          const fromEvent = enteredAt.get(l.id);
          const since = fromEvent ?? l.created_at;
          return { l, since, viaEvent: Boolean(fromEvent) };
        })
        .filter((x) => now - x.since >= minSeconds)
        .sort((a, b) => a.since - b.since);

      const porEtapa = new Map<string, number>();
      const porResp = new Map<string, number>();
      for (const { l } of stalled) {
        const e = `${lk.pipelineName(l.pipeline_id)} / ${lk.statusName(l.pipeline_id, l.status_id)}`;
        porEtapa.set(e, (porEtapa.get(e) ?? 0) + 1);
        const r = lk.userName(l.responsible_user_id) ?? "(sem responsável)";
        porResp.set(r, (porResp.get(r) ?? 0) + 1);
      }
      const max = args.max_resultados ?? 100;
      return clean({
        agora: fmtTs(now),
        criterio_horas: args.horas,
        leads_abertos_analisados: leads.length,
        analise_truncada: truncated || undefined,
        total_parados: stalled.length,
        por_etapa: Object.fromEntries([...porEtapa].sort((a, b) => b[1] - a[1])),
        por_responsavel: Object.fromEntries([...porResp].sort((a, b) => b[1] - a[1])),
        leads: stalled.slice(0, max).map(({ l, since, viaEvent }) =>
          clean({
            id: l.id,
            nome: l.name,
            valor: l.price || undefined,
            funil: lk.pipelineName(l.pipeline_id),
            etapa: lk.statusName(l.pipeline_id, l.status_id),
            responsavel: lk.userName(l.responsible_user_id),
            na_etapa_desde: fmtTs(since),
            horas_na_etapa: hoursBetween(since, now),
            dias_na_etapa: Math.round(((now - since) / 86400) * 10) / 10,
            base_calculo: viaEvent ? undefined : "criação do lead",
            ultima_atualizacao: fmtTs(l.updated_at),
          }),
        ),
        lista_truncada: stalled.length > max || undefined,
      });
    }),
  );

  /* ------------------------------------------------------------------ */
  server.registerTool(
    "loss_reasons_report",
    {
      title: "Relatório de motivos de perda",
      description:
        "Relatório de leads perdidos (etapa 'Venda perdida') num período de fechamento: quantidade e valor por motivo de perda, e motivos por responsável. Use para entender por que se perde venda, comparar atendentes ou acompanhar a evolução das perdas. Padrão: últimos 30 dias.",
      inputSchema: {
        fechado_de: z.string().optional().describe("Início do período (AAAA-MM-DD). Padrão: 30 dias atrás."),
        fechado_ate: z.string().optional().describe("Fim do período (AAAA-MM-DD, inclusive). Padrão: agora."),
        funil: idOrName.optional().describe("Funil (ID ou nome). Padrão: todos."),
        responsaveis: z.array(idOrName).optional().describe("Restringe a estes responsáveis."),
        max_leads: z.number().int().min(1).max(5000).optional().describe("Teto de leads analisados (padrão 3000)."),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const { from, to } = period(args.fechado_de, args.fechado_ate);
      const pipelines = args.funil !== undefined ? [await resolvePipeline(args.funil)] : await getPipelines();
      const q: Query = await buildLeadQuery({ responsaveis: args.responsaveis });
      pipelines.forEach((p, i) => {
        q[`filter[statuses][${i}][pipeline_id]`] = p.id;
        q[`filter[statuses][${i}][status_id]`] = LOST_STATUS_ID;
      });
      q["filter[closed_at][from]"] = from;
      q["filter[closed_at][to]"] = to;
      q.with = "loss_reason";
      const { items, truncated } = await paginate<any>("/leads", "leads", q, args.max_leads ?? 3000);
      const lk = await lookups();

      const byReason = new Map<string, { quantidade: number; valor: number }>();
      const byUser = new Map<string, { total: number; motivos: Record<string, number> }>();
      for (const l of items) {
        const reason = l._embedded?.loss_reason?.[0]?.name ?? "(sem motivo)";
        const r = byReason.get(reason) ?? { quantidade: 0, valor: 0 };
        r.quantidade++;
        r.valor += l.price || 0;
        byReason.set(reason, r);
        const user = lk.userName(l.responsible_user_id) ?? "(sem responsável)";
        const u = byUser.get(user) ?? { total: 0, motivos: {} };
        u.total++;
        u.motivos[reason] = (u.motivos[reason] ?? 0) + 1;
        byUser.set(user, u);
      }
      return clean({
        periodo: { de: fmtTs(from), ate: fmtTs(to) },
        funis: pipelines.map((p) => p.name),
        total_perdidos: items.length,
        valor_total_perdido: items.reduce((s, l) => s + (l.price || 0), 0),
        truncado: truncated || undefined,
        por_motivo: [...byReason]
          .sort((a, b) => b[1].quantidade - a[1].quantidade)
          .map(([motivo, v]) => ({ motivo, ...v, percentual: pct(v.quantidade, items.length) })),
        por_responsavel: [...byUser]
          .sort((a, b) => b[1].total - a[1].total)
          .map(([responsavel, v]) => ({
            responsavel,
            total: v.total,
            motivos: Object.fromEntries(Object.entries(v.motivos).sort((a, b) => b[1] - a[1])),
          })),
      });
    }),
  );

  /* ------------------------------------------------------------------ */
  server.registerTool(
    "pipeline_report",
    {
      title: "Relatório do funil",
      description:
        "Relatório de um funil para os leads CRIADOS no período (coorte): quantos estão em cada etapa, alcance aproximado de cada etapa, ganhos, perdidos e taxa de conversão, no total e por responsável. Opcionalmente inclui as entradas em cada etapa no período (pelo histórico de eventos), que mostram a movimentação real do funil. Use para reuniões de resultado, comparar atendentes e achar onde o funil vaza. Padrão: funil principal, últimos 30 dias.",
      inputSchema: {
        funil: idOrName.optional().describe("Funil (ID ou nome). Padrão: funil principal."),
        criado_de: z.string().optional().describe("Início do período de criação (AAAA-MM-DD). Padrão: 30 dias atrás."),
        criado_ate: z.string().optional().describe("Fim do período (AAAA-MM-DD, inclusive). Padrão: agora."),
        responsaveis: z.array(idOrName).optional().describe("Restringe a estes responsáveis."),
        incluir_entradas_por_etapa: z.boolean().optional().describe("Contar entradas em cada etapa no período via eventos (padrão true; mais lento)."),
        max_leads: z.number().int().min(1).max(5000).optional().describe("Teto de leads analisados (padrão 3000)."),
      },
      annotations: READ_ONLY,
    },
    safe(async (args) => {
      const { from, to } = period(args.criado_de, args.criado_ate);
      const pipeline =
        args.funil !== undefined
          ? await resolvePipeline(args.funil)
          : (await getPipelines()).find((p) => p.isMain) ?? (await getPipelines())[0];
      const q = await buildLeadQuery({ funil: pipeline.id, responsaveis: args.responsaveis });
      q["filter[created_at][from]"] = from;
      q["filter[created_at][to]"] = to;
      const { items, truncated } = await paginate<any>("/leads", "leads", q, args.max_leads ?? 3000);
      const lk = await lookups();

      const sortOf = new Map(pipeline.statuses.map((s) => [s.id, s.sort]));
      const openStatuses = pipeline.statuses.filter((s) => s.id !== WON_STATUS_ID && s.id !== LOST_STATUS_ID);
      const won = items.filter((l) => l.status_id === WON_STATUS_ID);
      const lost = items.filter((l) => l.status_id === LOST_STATUS_ID);

      const etapas = openStatuses.map((s) => {
        const atuais = items.filter((l) => l.status_id === s.id).length;
        // Alcance aproximado: está nesta etapa ou numa posterior, ou foi ganho.
        // Perdidos não entram (não sabemos em que etapa foram perdidos sem o histórico).
        const alcance =
          items.filter((l) => l.status_id !== LOST_STATUS_ID && l.status_id !== WON_STATUS_ID && (sortOf.get(l.status_id) ?? -1) >= s.sort).length +
          won.length;
        return { id: s.id, etapa: s.name, ordem: s.sort, leads_atuais: atuais, alcance_aprox: alcance, alcance_pct: pct(alcance, items.length) };
      });

      const users = new Map<number, any[]>();
      for (const l of items) users.set(l.responsible_user_id, [...(users.get(l.responsible_user_id) ?? []), l]);
      const porResponsavel = [...users]
        .map(([uid, ls]) => {
          const g = ls.filter((l) => l.status_id === WON_STATUS_ID);
          const p = ls.filter((l) => l.status_id === LOST_STATUS_ID);
          const porEtapa: Record<string, number> = {};
          for (const l of ls) {
            if (l.status_id === WON_STATUS_ID || l.status_id === LOST_STATUS_ID) continue;
            const n = lk.statusName(l.pipeline_id, l.status_id)!;
            porEtapa[n] = (porEtapa[n] ?? 0) + 1;
          }
          return {
            responsavel: lk.userName(uid) ?? "(sem responsável)",
            total: ls.length,
            abertos: ls.length - g.length - p.length,
            ganhos: g.length,
            perdidos: p.length,
            conversao_pct: pct(g.length, ls.length),
            conversao_fechados_pct: pct(g.length, g.length + p.length),
            valor_ganho: g.reduce((s, l) => s + (l.price || 0), 0),
            abertos_por_etapa: porEtapa,
          };
        })
        .sort((a, b) => b.total - a.total);

      let entradas: Record<string, number> | undefined;
      let entradasTruncadas = false;
      if (args.incluir_entradas_por_etapa !== false) {
        const eq: Query = {
          "filter[type]": "lead_status_changed",
          "filter[created_at][from]": from,
          "filter[created_at][to]": to,
        };
        pipeline.statuses.forEach((s, i) => {
          eq[`filter[value_after][leads_statuses][${i}][pipeline_id]`] = pipeline.id;
          eq[`filter[value_after][leads_statuses][${i}][status_id]`] = s.id;
        });
        const { items: events, truncated: t } = await paginate<any>("/events", "events", eq, 5000, 100);
        entradasTruncadas = t;
        const distinct = new Map<number, Set<number>>();
        for (const e of events) {
          const sid = e.value_after?.[0]?.lead_status?.id;
          if (!sid) continue;
          if (!distinct.has(sid)) distinct.set(sid, new Set());
          distinct.get(sid)!.add(e.entity_id);
        }
        entradas = Object.fromEntries(
          pipeline.statuses.map((s) => [lk.statusName(pipeline.id, s.id)!, distinct.get(s.id)?.size ?? 0]),
        );
      }

      return clean({
        funil: pipeline.name,
        periodo_criacao: { de: fmtTs(from), ate: fmtTs(to) },
        total_leads: items.length,
        truncado: truncated || undefined,
        abertos: items.length - won.length - lost.length,
        ganhos: won.length,
        perdidos: lost.length,
        conversao_pct: pct(won.length, items.length),
        conversao_fechados_pct: pct(won.length, won.length + lost.length),
        valor_ganho: won.reduce((s, l) => s + (l.price || 0), 0),
        etapas,
        por_responsavel: porResponsavel,
        entradas_por_etapa_no_periodo: entradas,
        entradas_truncadas: entradasTruncadas || undefined,
        observacoes: [
          "Coorte = leads criados no período que estão hoje neste funil (leads movidos para outro funil não entram).",
          "alcance_aprox = leads abertos na etapa ou adiante + ganhos; perdidos ficam de fora.",
          ...(entradas ? ["entradas_por_etapa_no_periodo = leads distintos (de qualquer data de criação) que entraram em cada etapa no período, pelo histórico de eventos."] : []),
        ],
      });
    }),
  );
}
