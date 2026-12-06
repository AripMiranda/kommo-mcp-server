# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/); versões seguem [SemVer](https://semver.org/lang/pt-BR/).

## [1.0.0] - 2026-12-05

Primeira versão pública.

### Adicionado
- Servidor MCP remoto (Streamable HTTP, stateless) com endpoint protegido por segredo no caminho (`/mcp/<MCP_SECRET_PATH>`); qualquer outro caminho responde 404.
- Tools de leitura: `list_pipelines`, `list_users`, `list_custom_fields`, `search_leads`, `get_lead`, `get_lead_events`, `list_tasks`, `leads_stalled`, `loss_reasons_report`, `pipeline_report`.
- Tools de escrita: `update_lead`, `bulk_update_leads` (dry-run por padrão, até 50 leads), `create_task`, `add_note`, com auditoria em `logs/writes.log`.
- Cliente Kommo com limite de 6 req/s, retry com backoff em 429/5xx, paginação automática e cache de metadados de 10 minutos.
- Job `repescagem`: move leads entre duas etapas em cotas distribuídas ao longo do dia, com teto diário, tag para leads sem telefone, lock, estado e log.
- Job `concluir-respondidas`: conclui tarefas de "responder o lead" somente quando um usuário do Kommo respondeu no chat depois da tarefa e o cliente não escreveu de novo.
- Configuração de negócio em `config.json` (modelo em `config.example.json`) e de segredos/chaves em `.env` (modelo em `.env.example`). Os jobs começam desligados e em dry-run.
- Units systemd de exemplo (servidor e jobs com timers) com endurecimento (`ProtectSystem=strict`, escrita só em `logs/`).
- Variável `HOST` para escolher a interface de escuta (padrão `0.0.0.0`).
