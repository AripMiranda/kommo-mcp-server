/**
 * Teste local do token: chama as tools list_pipelines e list_users usando o .env.
 * Roda o servidor MCP em memória (sem HTTP), então valida token + código das tools
 * antes de subir para a VPS. Não precisa de MCP_SECRET_PATH.
 *
 *   npm run test:kommo
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";

async function main() {
  const server = createMcpServer();
  const client = new Client({ name: "teste-local", version: "1.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);

  const { tools } = await client.listTools();
  console.log(`✔ ${tools.length} tools registradas: ${tools.map((t) => t.name).join(", ")}\n`);

  let failed = false;
  for (const name of ["list_pipelines", "list_users"]) {
    const res: any = await client.callTool({ name, arguments: {} });
    const text = res.content?.[0]?.text ?? "";
    if (res.isError) {
      failed = true;
      console.error(`✘ ${name}: ${text}\n`);
      continue;
    }
    const data = JSON.parse(text);
    console.log(`✔ ${name}: ${data.length} itens`);
    console.log(JSON.stringify(data, null, 2).slice(0, 3000) + "\n");
  }

  await client.close();
  await server.close();
  if (failed) {
    console.error("Falhou. Confira KOMMO_SUBDOMAIN e KOMMO_TOKEN no .env.");
    process.exit(1);
  }
  console.log("Tudo certo: o token tem acesso ao Kommo.");
}

main().catch((err) => {
  console.error(`✘ ${err.message}`);
  process.exit(1);
});
