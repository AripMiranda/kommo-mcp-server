import { config } from "../config.js";

/**
 * Datas: o Kommo trabalha com Unix timestamp (segundos, UTC).
 * - Saída: sempre convertida para America/Sao_Paulo no formato "AAAA-MM-DD HH:mm",
 *   que é legível e ordenável (melhor para o modelo comparar datas do que "05/12/2026").
 * - Entrada: aceitamos "AAAA-MM-DD" ou "AAAA-MM-DDTHH:mm[:ss]" sem fuso, interpretados como
 *   horário de Brasília. Como o Brasil está em UTC-3 fixo desde 2019, o offset é constante.
 */
const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: config.timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function fmtTs(ts: number | null | undefined): string | null {
  if (!ts) return null;
  return fmt.format(new Date(ts * 1000)); // sv-SE produz "2026-12-05 14:30"
}

const BRT_OFFSET = "-03:00";

/**
 * Converte data informada pelo usuário em Unix timestamp.
 * @param endOfDay se a data vier só com dia ("2026-12-05"), usa 23:59:59 (útil para "até").
 */
export function parseDate(input: string, endOfDay = false): number {
  const s = input.trim();
  let iso: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    iso = `${s}T${endOfDay ? "23:59:59" : "00:00:00"}${BRT_OFFSET}`;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    iso = s.replace(" ", "T") + (s.length === 16 ? ":00" : "") + BRT_OFFSET;
  } else {
    iso = s; // já tem fuso (ex.: 2026-12-05T10:00:00Z)
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new Error(`Data inválida: "${input}". Use AAAA-MM-DD ou AAAA-MM-DDTHH:mm (horário de Brasília).`);
  }
  return Math.floor(ms / 1000);
}

export function nowTs(): number {
  return Math.floor(Date.now() / 1000);
}

/** Início do dia (00:00 em Brasília) do timestamp informado. */
export function startOfDayBRT(ts: number): number {
  const day = fmt.format(new Date(ts * 1000)).slice(0, 10);
  return parseDate(day);
}

export function hoursBetween(fromTs: number, toTs: number): number {
  return Math.round(((toTs - fromTs) / 3600) * 10) / 10;
}
