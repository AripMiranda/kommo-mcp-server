import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Auditoria de escritas em logs/writes.log, uma linha JSON por operação (JSONL).
 * Por quê JSONL: dá para ler com `tail -f`, filtrar com `grep`/`jq` e nunca corrompe o arquivo
 * inteiro se o processo cair no meio. Gravamos antes/depois para permitir desfazer na mão.
 * O caminho é relativo ao projeto (não ao cwd) para funcionar igual no systemd e no terminal.
 */
const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../logs");
const LOG_FILE = path.join(LOG_DIR, "writes.log");

export interface WriteLogEntry {
  tool: string;
  ids: number[];
  before?: unknown;
  after?: unknown;
  request?: unknown;
  ok: boolean;
  error?: string;
}

export async function logWrite(entry: WriteLogEntry): Promise<void> {
  const line = JSON.stringify({ data: new Date().toISOString(), ...entry }) + "\n";
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_FILE, line, { encoding: "utf8", mode: 0o640 });
  } catch (err) {
    // Falha de log não deve derrubar a operação, mas precisa aparecer no journal.
    console.error(`[writes.log] falha ao gravar log: ${(err as Error).message}`);
  }
}
