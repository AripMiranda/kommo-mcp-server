import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config, getSecretPath } from "./config.js";
import { createMcpServer } from "./server.js";

/**
 * Servidor HTTP.
 *
 * - Transporte Streamable HTTP em modo STATELESS: cada POST cria um McpServer + transport novos.
 *   Por quê: as tools são pedido/resposta (não precisam de sessão), o servidor sobrevive a restart
 *   sem "sessão inválida" no Claude.ai, e não guardamos estado em memória por cliente.
 *   O que é caro (cache de funis/usuários e fila de rate limit) é global ao processo e continua compartilhado.
 * - enableJsonResponse: respostas em JSON simples em vez de stream SSE. Por quê: atravessa o
 *   proxy reverso sem depender de proxy_buffering/timeouts de stream e é mais fácil de testar com curl.
 * - Interface configurável (HOST): 0.0.0.0 quando o proxy roda em Docker e chega pelo gateway da
 *   rede Docker (aí a porta precisa ser fechada no firewall para todo o resto); 127.0.0.1 quando o
 *   proxy roda no próprio host.
 */

const SECRET = getSecretPath();
const SECRET_BUF = Buffer.from(SECRET);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", "loopback, uniquelocal"); // atrás do NPM (rede Docker privada)

/** Compara o segredo em tempo constante (evita descobrir o segredo medindo tempo de resposta). */
function secretMatches(candidate: string): boolean {
  const buf = Buffer.from(candidate);
  return buf.length === SECRET_BUF.length && timingSafeEqual(buf, SECRET_BUF);
}

/** Log de acesso SEM a URL (ela contém o segredo). */
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  // Calculado agora: o roteamento do Express reescreve req.path depois.
  const route = req.path.startsWith("/mcp/") ? "/mcp/***" : "(outro)";
  res.on("finish", () => {
    console.log(`${new Date().toISOString()} ${req.method} ${route} ${res.statusCode} ${Date.now() - start}ms`);
  });
  next();
});

const mcpRouter = express.Router();
mcpRouter.use(express.json({ limit: "1mb" }));

mcpRouter.post("/", async (req: Request, res: Response) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(`Erro ao processar requisição MCP: ${(err as Error).message}`);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Erro interno" }, id: null });
    }
  }
});

// Em modo stateless não há stream GET nem sessão para encerrar com DELETE.
mcpRouter.all("/", (_req: Request, res: Response) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Método não permitido." },
    id: null,
  });
});

app.use("/mcp/:secret", (req: Request, res: Response, next: NextFunction) => {
  const secret = String(req.params.secret ?? "");
  if (!secretMatches(secret)) {
    res.status(404).end();
    return;
  }
  mcpRouter(req, res, next);
});

// Qualquer outro caminho: 404 sem corpo (não revela que existe um servidor MCP aqui).
app.use((_req: Request, res: Response) => {
  res.status(404).end();
});

// JSON malformado e outros erros: resposta genérica, sem stack trace.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  const status = err?.status === 400 || err?.type === "entity.parse.failed" ? 400 : err?.status === 413 ? 413 : 500;
  if (status === 500) console.error(`Erro não tratado: ${err?.message}`);
  if (!res.headersSent) res.status(status).end();
});

const httpServer = app.listen(config.port, config.host, () => {
  console.log(`kommo-mcp ouvindo em ${config.host}:${config.port} (endpoint /mcp/***)`);
});

// Relatórios grandes podem levar dezenas de segundos (rate limit de 6 req/s).
httpServer.requestTimeout = 5 * 60 * 1000;
httpServer.headersTimeout = 65 * 1000;

function shutdown(signal: string) {
  console.log(`${signal} recebido, encerrando...`);
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
