import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Configuração de negócio dos jobs, lida de config.json na raiz do projeto (fora do git).
 * Modelo: config.example.json. O servidor MCP não precisa deste arquivo; só os jobs.
 *
 * Divisão:
 * - .env          -> segredos e chaves liga/desliga (TOKEN, *_ATIVA, *_DRY_RUN).
 * - config.json   -> estrutura da sua conta (IDs de funil/etapas, textos de tarefa, horários).
 */
export const CONFIG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../config.json");

export interface RepescagemConfig {
  pipeline_id: number;
  etapas: { repescagem: number; repescagem_enviada: number };
  por_dia: number;
  hora_inicio: number;
  hora_fim: number;
  /** 0 = domingo ... 6 = sábado */
  dias_semana: number[];
  tag_sem_telefone: string;
  pausa_entre_leads_seg: number;
}

export interface ConcluirRespondidasConfig {
  textos_tarefa: string[];
  vencida_ha_minutos: number;
  /** "{quando}" vira "DD/MM HH:MM" da última resposta da atendente. */
  texto_resultado: string;
}

function loadRaw(): any {
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    throw new Error(`config.json não encontrado em ${CONFIG_PATH}. Copie config.example.json para config.json e preencha.`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`config.json inválido: ${(err as Error).message}`);
  }
}

const isPosInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
const isHour = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 23;

export function loadRepescagemConfig(): RepescagemConfig {
  const c = loadRaw()?.repescagem;
  const erros: string[] = [];
  if (!c) throw new Error('config.json sem a seção "repescagem"');
  if (!isPosInt(c.pipeline_id)) erros.push("pipeline_id");
  if (!isPosInt(c.etapas?.repescagem)) erros.push("etapas.repescagem");
  if (!isPosInt(c.etapas?.repescagem_enviada)) erros.push("etapas.repescagem_enviada");
  if (!Number.isInteger(c.por_dia) || c.por_dia < 1 || c.por_dia > 1000) erros.push("por_dia (1 a 1000)");
  if (!isHour(c.hora_inicio) || !isHour(c.hora_fim) || c.hora_inicio > c.hora_fim) erros.push("hora_inicio/hora_fim (0 a 23, início <= fim)");
  if (!Array.isArray(c.dias_semana) || !c.dias_semana.length || !c.dias_semana.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
    erros.push("dias_semana (lista de 0=dom a 6=sáb)");
  }
  if (typeof c.tag_sem_telefone !== "string" || !c.tag_sem_telefone.trim()) erros.push("tag_sem_telefone");
  if (!Number.isInteger(c.pausa_entre_leads_seg) || c.pausa_entre_leads_seg < 0) erros.push("pausa_entre_leads_seg");
  if (erros.length) throw new Error(`config.json, seção "repescagem": campos inválidos: ${erros.join(", ")}`);
  return c as RepescagemConfig;
}

export function loadConcluirRespondidasConfig(): ConcluirRespondidasConfig {
  const c = loadRaw()?.concluir_respondidas;
  const erros: string[] = [];
  if (!c) throw new Error('config.json sem a seção "concluir_respondidas"');
  if (!Array.isArray(c.textos_tarefa) || !c.textos_tarefa.length || !c.textos_tarefa.every((t: unknown) => typeof t === "string" && t.trim())) {
    erros.push("textos_tarefa");
  }
  if (!Number.isInteger(c.vencida_ha_minutos) || c.vencida_ha_minutos < 0) erros.push("vencida_ha_minutos");
  if (typeof c.texto_resultado !== "string" || !c.texto_resultado.trim()) erros.push("texto_resultado");
  if (erros.length) throw new Error(`config.json, seção "concluir_respondidas": campos inválidos: ${erros.join(", ")}`);
  return { ...c, textos_tarefa: c.textos_tarefa.map((t: string) => t.trim()) } as ConcluirRespondidasConfig;
}
