import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerReadTools } from "./tools/read.js";
import { registerReportTools } from "./tools/reports.js";
import { registerWriteTools } from "./tools/write.js";

export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: "kommo-mcp", version: "1.0.0" },
    {
      instructions:
        "Servidor MCP do Kommo CRM. Datas são exibidas e interpretadas no horário de Brasília (America/Sao_Paulo). " +
        "Para descobrir IDs e nomes use list_pipelines, list_users e list_custom_fields. Filtros aceitam ID ou nome. " +
        "Escritas (update_lead, bulk_update_leads, create_task, add_note) só devem ser feitas a pedido explícito do usuário; " +
        "em massa, sempre rode bulk_update_leads com dry_run=true primeiro e peça confirmação.",
    },
  );
  registerReadTools(server);
  registerReportTools(server);
  registerWriteTools(server);
  return server;
}
