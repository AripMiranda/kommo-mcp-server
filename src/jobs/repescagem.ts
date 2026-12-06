import { open, readFile, rename, stat, unlink, writeFile, appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { chunk, kommo } from "../kommo/client.js";
import { loadRepescagemConfig, type RepescagemConfig } from "./jobConfig.js";

/**
 * Gotejamento diário de repescagem.
 *
 * Move poucos leads por vez de uma etapa "repescagem" para uma etapa "repescagem enviada" (IDs em
 * config.json). A ideia é que a entrada na etapa de destino dispare um Salesbot no Kommo que manda
 * a mensagem. Como o WhatsApp limita envios por dia, o ritmo é baixo e espalhado ao longo do dia.
 *
 * Quem chama é o kommo-repescagem.timer (de hora em hora, dentro da janela configurada).
 * Cada execução é um processo curto: lê .env e config.json, faz o trabalho e sai. Por isso uma
 * mudança nesses arquivos vale a partir da próxima execução, sem restart.
 *
 * A janela (hora_inicio, hora_fim, dias_semana) fica em config.json e entra no cálculo da cota.
 * Ela precisa bater com o OnCalendar do timer: o config define a conta, o timer define quando roda.
 *
 * Uso: node dist/jobs/repescagem.js [--dry-run]
 *   --dry-run  força a simulação, mesmo com REPESCAGEM_ATIVA=false (para testar sem ligar).
 */

/** Configuração de negócio (config.json), carregada no início de main(). */
let CFG!: RepescagemConfig;

/** Teto de leads examinados por execução (protege contra varrer milhares de leads sem telefone). */
const MAX_SCAN = 1000;
const PAGE_SIZE = 250;

/** Telefone válido = pelo menos 10 dígitos (DDD + número). "0" ou "-" não contam. */
const MIN_PHONE_DIGITS = 10;

/* ---------- Arquivos ---------- */

const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../logs");
const STATE_FILE = path.join(LOG_DIR, "repescagem-state.json");
const LOG_FILE = path.join(LOG_DIR, "repescagem.log");
const LOCK_FILE = path.join(LOG_DIR, "repescagem.lock");
const LOCK_STALE_MS = 30 * 60 * 1000;

/* ---------- Configuração (.env) ---------- */

function envBool(name: string, def: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return def;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`${name} deve ser "true" ou "false" (veio "${v}")`);
}

/* ---------- Relógio (fuso de config.ts) ---------- */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function nowLocal() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: config.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    stamp: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,
    hour: Number(parts.hour),
    weekday: parts.weekday as string, // Sun, Mon, ...
  };
}

/* ---------- Estado do dia ---------- */

interface DayState {
  data: string; // AAAA-MM-DD (fuso local)
  movidos: number;
}

async function readState(today: string): Promise<DayState> {
  let raw: string;
  try {
    raw = await readFile(STATE_FILE, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { data: today, movidos: 0 };
    throw err;
  }
  // Estado ilegível => para tudo. Zerar a contagem poderia estourar o limite diário.
  let s: DayState | null = null;
  try {
    s = JSON.parse(raw) as DayState;
  } catch {
    /* tratado abaixo */
  }
  if (!s || typeof s.data !== "string" || !Number.isInteger(s.movidos) || s.movidos < 0) {
    throw new Error(`${STATE_FILE} inválido. Corrija ou apague o arquivo (apagar zera a contagem de hoje).`);
  }
  return s.data === today ? s : { data: today, movidos: 0 };
}

/** Grava em arquivo temporário e renomeia: uma queda no meio nunca deixa o JSON pela metade. */
async function writeState(s: DayState): Promise<void> {
  const tmp = `${STATE_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(s) + "\n", { encoding: "utf8", mode: 0o640 });
  await rename(tmp, STATE_FILE);
}

/* ---------- Trava contra duas execuções ao mesmo tempo ---------- */

async function acquireLock(): Promise<boolean> {
  try {
    const fh = await open(LOCK_FILE, "wx", 0o640);
    await fh.writeFile(String(process.pid));
    await fh.close();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const st = await stat(LOCK_FILE).catch(() => null);
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      await unlink(LOCK_FILE).catch(() => undefined); // trava esquecida por um processo que morreu
      return acquireLock();
    }
    return false;
  }
}

const releaseLock = () => unlink(LOCK_FILE).catch(() => undefined);

/* ---------- Log ---------- */

interface RunLog {
  data: string;
  modo: "real" | "dry_run" | "desativada" | "fora_da_janela" | "travada" | "erro";
  estado_antes?: number;
  cota?: number;
  movidos?: number[];
  moveria?: number[];
  sem_telefone?: { id: number; motivo: string }[];
  falhas?: { id: number; erro: string }[];
  examinados?: number;
  ja_marcados_sem_telefone?: number;
  total_hoje?: number;
  limite_dia?: number;
  obs?: string;
}

async function writeLog(entry: RunLog): Promise<void> {
  const line = JSON.stringify(entry) + "\n";
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_FILE, line, { encoding: "utf8", mode: 0o640 });
  } catch (err) {
    console.error(`[repescagem.log] falha ao gravar: ${(err as Error).message}`);
  }
  // Resumo também no journal (systemd), em uma linha.
  console.log(line.trim());
}

/* ---------- Kommo ---------- */

interface Candidate {
  id: number;
  contactIds: number[];
}

function phoneDigits(contact: any): string[] {
  const fields: any[] = contact?.custom_fields_values ?? [];
  return fields
    .filter((f) => f.field_code === "PHONE")
    .flatMap((f) => (f.values ?? []).map((v: any) => String(v.value ?? "").replace(/\D/g, "")));
}

/**
 * Percorre a etapa "repescagem" do mais novo para o mais antigo até achar `quota` leads com
 * telefone. Leads sem telefone encontrados no caminho vão para `semTelefone`.
 */
async function pickLeads(quota: number) {
  const comTelefone: number[] = [];
  const semTelefone: { id: number; motivo: string }[] = [];
  let examinados = 0;
  let jaMarcados = 0;

  for (let page = 1; comTelefone.length < quota && examinados < MAX_SCAN; page++) {
    const data = await kommo.get("/leads", {
      "filter[statuses][0][pipeline_id]": CFG.pipeline_id,
      "filter[statuses][0][status_id]": CFG.etapas.repescagem,
      "order[created_at]": "desc",
      with: "contacts",
      limit: PAGE_SIZE,
      page,
    });
    const leads: any[] = data?._embedded?.leads ?? [];
    if (!leads.length) break;
    examinados += leads.length;

    // A API v4 não filtra por tag: a exclusão é feita aqui.
    const pending: Candidate[] = [];
    for (const l of leads) {
      const tags: string[] = (l._embedded?.tags ?? []).map((t: any) => t.name);
      if (tags.includes(CFG.tag_sem_telefone)) {
        jaMarcados++;
        continue;
      }
      pending.push({ id: l.id, contactIds: (l._embedded?.contacts ?? []).map((c: any) => c.id) });
    }

    // Contatos em blocos de 50 leads (o filtro por ID vai na URL). Para assim que a cota fecha.
    for (const part of chunk(pending, 50)) {
      if (comTelefone.length >= quota) break;
      const contactIds = [...new Set(part.flatMap((c) => c.contactIds))];
      const phonesByContact = new Map<number, string[]>();
      if (contactIds.length) {
        const res = await kommo.get("/contacts", { "filter[id][]": contactIds, limit: 250 });
        for (const c of res?._embedded?.contacts ?? []) phonesByContact.set(c.id, phoneDigits(c));
      }
      for (const c of part) {
        if (comTelefone.length >= quota) break;
        if (!c.contactIds.length) {
          semTelefone.push({ id: c.id, motivo: "sem contato" });
          continue;
        }
        const phones = c.contactIds.flatMap((id) => phonesByContact.get(id) ?? []);
        if (!phones.length) semTelefone.push({ id: c.id, motivo: "contato sem telefone" });
        else if (!phones.some((p) => p.length >= MIN_PHONE_DIGITS)) {
          semTelefone.push({ id: c.id, motivo: "telefone inválido" });
        } else comTelefone.push(c.id);
      }
    }

    if (!data?._links?.next?.href || leads.length < PAGE_SIZE) break;
  }
  return { comTelefone, semTelefone, examinados, jaMarcados };
}

async function tagSemTelefone(ids: number[]): Promise<void> {
  for (const part of chunk(ids, 50)) {
    await kommo.patch(
      "/leads",
      part.map((id) => ({ id, tags_to_add: [{ name: CFG.tag_sem_telefone }] })),
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------- Execução ---------- */

async function main(): Promise<number> {
  const forceDry = process.argv.includes("--dry-run");
  const ativa = envBool("REPESCAGEM_ATIVA", false);
  const dryRunEnv = envBool("REPESCAGEM_DRY_RUN", true); // valida sempre, mesmo com --dry-run
  const dryRun = forceDry || dryRunEnv;
  const hh = (h: number) => `${String(h).padStart(2, "0")}h`;
  const now = nowLocal();

  if (!ativa && !forceDry) {
    await writeLog({ data: now.stamp, modo: "desativada", obs: "REPESCAGEM_ATIVA=false" });
    return 0;
  }

  CFG = loadRepescagemConfig();
  const porDia = CFG.por_dia;
  const FIRST_HOUR = CFG.hora_inicio;
  const LAST_HOUR = CFG.hora_fim;
  const inWindow = CFG.dias_semana.includes(WEEKDAYS.indexOf(now.weekday)) && now.hour >= FIRST_HOUR && now.hour <= LAST_HOUR;
  if (!inWindow && !dryRun) {
    await writeLog({ data: now.stamp, modo: "fora_da_janela", obs: `fora dos dias/horário do config.json (${hh(FIRST_HOUR)}-${hh(LAST_HOUR)})` });
    return 0;
  }

  await mkdir(LOG_DIR, { recursive: true });
  if (!(await acquireLock())) {
    await writeLog({ data: now.stamp, modo: "travada", obs: "outra execução em andamento" });
    return 0;
  }

  try {
    const state = await readState(now.date);
    const restanteDia = Math.max(0, porDia - state.movidos);
    // Execuções restantes hoje, contando esta. Fora da janela (só em simulação), simula a primeira do dia.
    const h = inWindow ? now.hour : FIRST_HOUR;
    const execRestantes = LAST_HOUR - h + 1;
    const cota = Math.min(restanteDia, Math.ceil(restanteDia / execRestantes));

    const base: RunLog = {
      data: now.stamp,
      modo: dryRun ? "dry_run" : "real",
      estado_antes: state.movidos,
      cota,
      limite_dia: porDia,
      ...(inWindow ? {} : { obs: `fora da janela: simulando a execução das ${hh(FIRST_HOUR)}` }),
    };

    if (cota === 0) {
      await writeLog({ ...base, movidos: [], total_hoje: state.movidos, obs: "limite do dia atingido" });
      return 0;
    }

    const pick = await pickLeads(cota);
    const info = {
      sem_telefone: pick.semTelefone,
      examinados: pick.examinados,
      ja_marcados_sem_telefone: pick.jaMarcados,
    };

    if (dryRun) {
      await writeLog({ ...base, ...info, moveria: pick.comTelefone, total_hoje: state.movidos });
      return 0;
    }

    if (pick.semTelefone.length) await tagSemTelefone(pick.semTelefone.map((s) => s.id));

    const movidos: number[] = [];
    const falhas: { id: number; erro: string }[] = [];
    for (const [i, id] of pick.comTelefone.entries()) {
      if (i > 0) await sleep(CFG.pausa_entre_leads_seg * 1000);
      // Revalida o teto antes de cada lead: a contagem gravada é a fonte da verdade.
      if (state.movidos >= porDia) break;
      try {
        await kommo.patch(`/leads/${id}`, { pipeline_id: CFG.pipeline_id, status_id: CFG.etapas.repescagem_enviada });
        movidos.push(id);
        state.movidos++;
        await writeState(state); // grava a cada lead: se cair no meio, a contagem continua certa
      } catch (err) {
        falhas.push({ id, erro: (err as Error).message });
      }
    }

    await writeLog({ ...base, ...info, movidos, falhas, total_hoje: state.movidos });
    return falhas.length && !movidos.length ? 1 : 0;
  } finally {
    await releaseLock();
  }
}

// Como root, o log e o estado nasceriam com dono root e o serviço (kommo-mcp) não conseguiria
// mais gravar. Sai antes de tocar em qualquer arquivo.
if (process.getuid?.() === 0) {
  console.error("Não rode como root. Use: sudo -u kommo-mcp /usr/bin/node dist/jobs/repescagem.js --dry-run");
  process.exit(2);
}

main()
  .then((code) => process.exit(code))
  .catch(async (err) => {
    // A trava (se havia) já foi solta no finally; erro antes dela não toca na trava de outro processo.
    await writeLog({ data: nowLocal().stamp, modo: "erro", obs: (err as Error).message });
    process.exit(1);
  });
