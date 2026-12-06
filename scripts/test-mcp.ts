/**
 * Teste de ponta a ponta pelo HTTP (como o Claude.ai faz): conecta via Streamable HTTP,
 * lista as tools e chama list_pipelines.
 *
 *   npm run test:mcp                               -> http://127.0.0.1:PORT/mcp/<MCP_SECRET_PATH> (servidor local)
 *   npm run test:mcp -- https://mcp.exemplo.com.br   -> testa a URL pública
 *
 * O segredo vem do .env e nunca é impresso.
 */
import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function main() {
  const secret = process.env.MCP_SECRET_PATH;
  if (!secret) throw new Error("MCP_SECRET_PATH ausente no .env");
  const base = (process.argv[2] ?? `http://127.0.0.1:${process.env.PORT ?? 3010}`).replace(/\/$/, "");
  const url = new URL(`${base}/mcp/${secret}`);
  console.log(`Conectando em ${base}/mcp/***`);

  const client = new Client({ name: "teste-http", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  const { tools } = await client.listTools();
  console.log(`✔ ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);

  const res: any = await client.callTool({ name: "list_pipelines", arguments: {} });
  if (res.isError) throw new Error(res.content?.[0]?.text);
  console.log(`✔ list_pipelines: ${JSON.parse(res.content[0].text).length} funis`);

  // Caminho errado tem que dar 404
  const wrong = await fetch(`${base}/mcp/segredo-errado`, { method: "POST" });
  console.log(`${wrong.status === 404 ? "✔" : "✘"} caminho errado retorna ${wrong.status}`);
  await client.close();
}

main().catch((err) => {
  console.error(`✘ ${err.message}`);
  process.exit(1);
});
