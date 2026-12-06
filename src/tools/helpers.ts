import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { KommoError } from "../kommo/client.js";

/**
 * Toda tool devolve JSON compacto (sem indentação: indentação gasta tokens à toa).
 * Erros viram `isError: true` com mensagem em português, assim o Claude entende o que
 * deu errado e pode corrigir o pedido, em vez de a conexão MCP inteira falhar.
 */
export function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

export function fail(err: unknown): CallToolResult {
  let msg = err instanceof Error ? err.message : String(err);
  if (err instanceof KommoError && err.details) {
    // Detalhes de validação do Kommo (ex.: campo inválido) ajudam o modelo a corrigir o pedido.
    const d = JSON.stringify(err.details);
    msg += ` Detalhes: ${d.length > 1500 ? d.slice(0, 1500) + "..." : d}`;
  }
  return { content: [{ type: "text", text: `Erro: ${msg}` }], isError: true };
}

export function safe<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}
