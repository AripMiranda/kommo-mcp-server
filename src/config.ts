import "dotenv/config";

/**
 * Configuração lida do .env. Falha cedo (no boot) se algo obrigatório faltar:
 * é melhor o systemd mostrar o erro na hora do que o servidor subir "meio funcionando".
 * Nenhum valor sensível é impresso nas mensagens de erro.
 */
function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    throw new Error(`Variável de ambiente obrigatória ausente: ${name} (veja .env.example)`);
  }
  return v;
}

const subdomain = required("KOMMO_SUBDOMAIN");
if (!/^[a-z0-9-]+$/i.test(subdomain)) {
  throw new Error("KOMMO_SUBDOMAIN inválido (use só o subdomínio, ex.: minhaempresa)");
}

const port = Number(process.env.PORT ?? 3010);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error("PORT inválida");
}

const host = process.env.HOST?.trim() || "0.0.0.0";

export const config = {
  /** 0.0.0.0 quando o proxy roda em Docker (chega pelo gateway); 127.0.0.1 quando roda no próprio host. */
  host,
  kommoSubdomain: subdomain,
  kommoBaseUrl: `https://${subdomain}.kommo.com/api/v4`,
  kommoToken: required("KOMMO_TOKEN"),
  port,
  /** Fuso usado para exibir e interpretar datas. O Brasil não tem horário de verão desde 2019 (UTC-3 fixo). */
  timeZone: "America/Sao_Paulo",
} as const;

/**
 * O segredo da URL só é exigido pelo servidor HTTP (os scripts de teste locais não precisam dele).
 */
export function getSecretPath(): string {
  const s = required("MCP_SECRET_PATH");
  if (s.length < 32 || !/^[A-Za-z0-9_-]+$/.test(s)) {
    throw new Error(
      "MCP_SECRET_PATH precisa ter pelo menos 32 caracteres [A-Za-z0-9_-]. Gere um com: npm run gen-secret",
    );
  }
  return s;
}
