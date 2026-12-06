import { appendFile, mkdir, open, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { chunk, kommo, setMaxPerSecond } from "../kommo/client.js";
import { getUsers } from "../kommo/meta.js";
import { fmtTs } from "../util/time.js";
import { loadConcluirRespondidasConfig, type ConcluirRespondidasConfig } from "./jobConfig.js";

/**
 * Job noturno: conclui tarefas abertas com um texto específico (ex.: "Responder o Lead", criadas por
 * um robô de cadência quando o cliente escreve) SOMENTE quando uma atendente já respondeu no chat.
 * Na dúvida, a tarefa fica aberta. Textos e prazos em config.json (seção "concluir_respondidas").
 *
 * Como sabemos que a atendente respondeu (comportamento observado na API v4 do Kommo):
 * - As mensagens do chat são eventos incoming_chat_message / outgoing_chat_message. Eles têm
 *   entity_type=lead, mas o filtro da API por lead NÃO os devolve: só o filtro por CONTATO
 *   (filter[entity]=contact) traz. Por isso buscamos pelos contatos do lead.
 * - created_by da mensagem de saída: ID do usuário quando foi uma pessoa no Kommo; 0 quando foi
 *   robô/Salesbot (ou mensagem enviada fora do Kommo, ex.: pelo celular). 0 nunca conta como
 *   resposta humana.
 *
 * Regra para concluir (todas):
 *   1. tarefa aberta, de lead, texto exato (sem espaços nas pontas) igual a um de textos_tarefa;
 *   2. prazo vencido há mais de vencida_ha_minutos;
 *   3. existe mensagem de SAÍDA de um usuário do Kommo, no chat deste lead, depois da criação da tarefa;
 *   4. nenhuma mensagem de ENTRADA do cliente (em qualquer conversa dos contatos do lead) no mesmo
 *      segundo ou depois dessa última resposta humana, ou seja, a última mensagem é de saída.
 *
 * Uso: node dist/jobs/concluir-respondidas.js [--dry-run]
 *   --dry-run  força a simulação, mesmo com TAREFAS_AUTO_ATIVA=false.
 */

let CFG!: ConcluirRespondidasConfig;
const LOTE = 50;
const MAX_TAREFAS = 3000; // teto por execução
const MAX_RPS = 5;

const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../logs");
const LOG_FILE = path.join(LOG_DIR, "concluir-respondidas.log");
const LOCK_FILE = path.join(LOG_DIR, "concluir-respondidas.lock");
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;

/* ---------- utilitários (mesmo padrão da repescagem) ---------- */

function envBool(name: string, def: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return def;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`${name} deve ser "true" ou "false" (veio "${v}")`);
}

const stampFmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: config.timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const nowStamp = () => stampFmt.format(new Date());

/** "DD/MM HH:MM" no fuso local. */
function ddmmhhmm(ts: number): string {
  const s = fmtTs(ts)!; // "2026-12-05 14:30"
  return `${s.slice(8, 10)}/${s.slice(5, 7)} ${s.slice(11, 16)}`;
}

let locked = false;
async function acquireLock(): Promise<boolean> {
  try {
    const fh = await open(LOCK_FILE, "wx", 0o640);
    await fh.writeFile(String(process.pid));
    await fh.close();
    locked = true;
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const st = await stat(LOCK_FILE).catch(() => null);
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      await unlink(LOCK_FILE).catch(() => undefined);
      return acquireLock();
    }
    return false;
  }
}
async function releaseLock() {
  if (locked) await unlink(LOCK_FILE).catch(() => undefined);
  locked = false;
}

async function writeLog(entry: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify({ data: nowStamp(), ...entry }) + "\n";
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_FILE, line, { encoding: "utf8", mode: 0o640 });
  } catch (err) {
    console.error(`[concluir-respondidas.log] falha ao gravar: ${(err as Error).message}`);
  }
}

/* ---------- Kommo ---------- */

interface Tarefa {
  id: number;
  leadId: number;
  criadaEm: number;
  prazo: number;
  responsavel: number;
}

interface Decisao {
  tarefa: number;
  lead: number;
  concluir: boolean;
  motivo: string;
  resposta_em?: string; // "05/12 14:30"
  respondida_por?: number;
  respostaTs?: number;
}

/** Tarefas abertas com o texto exato e prazo vencido há mais de 1 h (ordem crescente de prazo). */
async function buscarTarefas(limiteTs: number) {
  const alvo: Tarefa[] = [];
  const ignoradasNaoLead: number[] = [];
  for (let page = 1; alvo.length < MAX_TAREFAS; page++) {
    const data = await kommo.get("/tasks", {
      "filter[is_completed]": 0,
      "order[complete_till]": "asc",
      limit: 250,
      page,
    });
    const tasks: any[] = data?._embedded?.tasks ?? [];
    let fim = false;
    for (const t of tasks) {
      if (t.complete_till >= limiteTs) {
        fim = true;
        break;
      }
      if (t.is_completed || !CFG.textos_tarefa.includes(String(t.text ?? "").trim())) continue;
      if (t.entity_type !== "leads" || !t.entity_id) {
        ignoradasNaoLead.push(t.id);
        continue;
      }
      alvo.push({ id: t.id, leadId: t.entity_id, criadaEm: t.created_at, prazo: t.complete_till, responsavel: t.responsible_user_id });
    }
    if (fim || !data?._links?.next?.href || tasks.length < 250) break;
  }
  return { alvo, ignoradasNaoLead };
}

/** Contatos de cada lead (em blocos de 50 IDs). */
async function contatosDosLeads(leadIds: number[]): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  for (const ids of chunk(leadIds, 50)) {
    const data = await kommo.get("/leads", { "filter[id][]": ids, with: "contacts", limit: 250 });
    for (const l of data?._embedded?.leads ?? []) {
      out.set(l.id, (l._embedded?.contacts ?? []).map((c: any) => c.id));
    }
  }
  return out;
}

interface Msg {
  dir: "in" | "out";
  ts: number;
  by: number;
  leadId: number | null; // null quando o evento está só no contato
}

/** Mensagens de chat dos contatos, a partir de `desde` (todas as páginas). */
async function mensagens(contactIds: number[], desde: number): Promise<Msg[]> {
  const out: Msg[] = [];
  for (const ids of chunk(contactIds, 10)) {
    for (let page = 1; ; page++) {
      const data = await kommo.get("/events", {
        "filter[entity]": "contact",
        "filter[entity_id]": ids.join(","),
        "filter[type]": "incoming_chat_message,outgoing_chat_message",
        "filter[created_at][from]": desde,
        limit: 100,
        page,
      });
      const evs: any[] = data?._embedded?.events ?? [];
      for (const e of evs) {
        out.push({
          dir: e.type === "incoming_chat_message" ? "in" : "out",
          ts: e.created_at,
          by: Number(e.created_by) || 0,
          leadId: e.entity_type === "lead" ? e.entity_id : null,
        });
      }
      if (!data?._links?.next?.href || evs.length < 100) break;
    }
  }
  return out;
}

function decidir(t: Tarefa, msgs: Msg[] | null, humanos: Set<number>): Decisao {
  const base = { tarefa: t.id, lead: t.leadId };
  if (msgs === null) return { ...base, concluir: false, motivo: "lead sem contato" };

  // Respostas humanas no chat DESTE lead, depois da criação da tarefa.
  const humanas = msgs.filter((m) => m.dir === "out" && m.leadId === t.leadId && m.ts > t.criadaEm && humanos.has(m.by));
  if (!humanas.length) {
    const robo = msgs.some((m) => m.dir === "out" && m.leadId === t.leadId && m.ts > t.criadaEm);
    return {
      ...base,
      concluir: false,
      motivo: robo ? "só mensagem de robô/fora do Kommo depois da tarefa" : "nenhuma resposta depois da tarefa",
    };
  }
  const ultima = humanas.reduce((a, b) => (b.ts > a.ts ? b : a));

  // Qualquer entrada do cliente (em qualquer conversa dos contatos) no mesmo segundo ou depois.
  // Mesmo segundo conta como "depois": a ordem dentro do segundo não é garantida.
  const clienteDepois = msgs.some((m) => m.dir === "in" && m.ts >= ultima.ts);
  if (clienteDepois) return { ...base, concluir: false, motivo: "cliente escreveu depois da última resposta" };

  return {
    ...base,
    concluir: true,
    motivo: "atendente respondeu e a última mensagem é de saída",
    resposta_em: ddmmhhmm(ultima.ts),
    respondida_por: ultima.by,
    respostaTs: ultima.ts,
  };
}

/* ---------- Execução ---------- */

async function main(): Promise<number> {
  const forceDry = process.argv.includes("--dry-run");
  const ativa = envBool("TAREFAS_AUTO_ATIVA", false);
  const dryEnv = envBool("TAREFAS_AUTO_DRY_RUN", true);
  const dryRun = forceDry || dryEnv;

  if (!ativa && !forceDry) {
    await writeLog({ modo: "desativada", obs: "TAREFAS_AUTO_ATIVA=false" });
    console.log("desativada (TAREFAS_AUTO_ATIVA=false)");
    return 0;
  }

  await mkdir(LOG_DIR, { recursive: true });
  if (!(await acquireLock())) {
    await writeLog({ modo: "travada", obs: "outra execução em andamento" });
    console.log("travada: outra execução em andamento");
    return 0;
  }

  try {
    CFG = loadConcluirRespondidasConfig();
    setMaxPerSecond(MAX_RPS);
    const users = await getUsers();
    const humanos = new Set(users.map((u) => u.id));
    const nomeUser = new Map(users.map((u) => [u.id, u.name]));

    const limiteTs = Math.floor((Date.now() - CFG.vencida_ha_minutos * 60_000) / 1000);
    const { alvo, ignoradasNaoLead } = await buscarTarefas(limiteTs);

    const leadIds = [...new Set(alvo.map((t) => t.leadId))];
    const contatos = await contatosDosLeads(leadIds);

    const decisoes: Decisao[] = [];
    for (const leadId of leadIds) {
      const tarefas = alvo.filter((t) => t.leadId === leadId);
      const cids = contatos.get(leadId) ?? [];
      const msgs = cids.length ? await mensagens(cids, Math.min(...tarefas.map((t) => t.criadaEm))) : null;
      for (const t of tarefas) decisoes.push(decidir(t, msgs, humanos));
    }

    const concluir = decisoes.filter((d) => d.concluir);
    const manter = decisoes.filter((d) => !d.concluir);
    const porMotivo: Record<string, number> = {};
    for (const d of manter) porMotivo[d.motivo] = (porMotivo[d.motivo] ?? 0) + 1;

    const resumo = {
      modo: dryRun ? "dry_run" : "real",
      examinadas: alvo.length,
      concluiria_ou_concluiu: concluir.length,
      mantidas: manter.length,
      mantidas_por_motivo: porMotivo,
      ignoradas_nao_lead: ignoradasNaoLead,
    };

    const fmt = (d: Decisao) =>
      `tarefa ${d.tarefa}  lead ${d.lead}  ${d.motivo}` +
      (d.respondida_por ? `  (${nomeUser.get(d.respondida_por)} em ${d.resposta_em})` : "");
    console.log(JSON.stringify(resumo, null, 2));
    console.log("\nExemplos a CONCLUIR:");
    for (const d of concluir.slice(0, 10)) console.log("  " + fmt(d));
    console.log("\nExemplos a MANTER:");
    for (const d of manter.slice(0, 10)) console.log("  " + fmt(d));

    const manterLog = manter.map(({ tarefa, lead, motivo }) => ({ tarefa, lead, motivo }));
    const concluirLog = concluir.map(({ tarefa, lead, resposta_em, respondida_por }) => ({ tarefa, lead, resposta_em, respondida_por }));

    if (dryRun) {
      await writeLog({ ...resumo, concluiria: concluirLog, mantidas_detalhe: manterLog });
      return 0;
    }

    const concluidas: number[] = [];
    const falhas: { ids: number[]; erro: string }[] = [];
    for (const lote of chunk(concluir, LOTE)) {
      const ids = lote.map((d) => d.tarefa);
      try {
        await kommo.patch(
          "/tasks",
          lote.map((d) => ({
            id: d.tarefa,
            is_completed: true,
            result: { text: CFG.texto_resultado.replaceAll("{quando}", d.resposta_em ?? "") },
          })),
        );
        concluidas.push(...ids);
      } catch (err) {
        falhas.push({ ids, erro: (err as Error).message });
      }
    }
    await writeLog({
      ...resumo,
      concluidas,
      concluidas_detalhe: concluirLog.filter((c) => concluidas.includes(c.tarefa)),
      mantidas_detalhe: manterLog,
      falhas,
    });
    console.log(`\nConcluídas: ${concluidas.length}. Falhas: ${falhas.reduce((n, f) => n + f.ids.length, 0)}.`);
    return falhas.length ? 1 : 0;
  } finally {
    await releaseLock();
  }
}

if (process.getuid?.() === 0) {
  console.error("Não rode como root. Use: sudo -u kommo-mcp /usr/bin/node dist/jobs/concluir-respondidas.js --dry-run");
  process.exit(2);
}

main()
  .then((code) => process.exit(code))
  .catch(async (err) => {
    await writeLog({ modo: "erro", obs: (err as Error).message });
    console.error(`Erro: ${(err as Error).message}`);
    await releaseLock();
    process.exit(1);
  });
