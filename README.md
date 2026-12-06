# kommo-mcp

Servidor **MCP remoto** (Model Context Protocol, transporte Streamable HTTP) que conecta o **Claude** ao **Kommo CRM**. Com ele, o Claude consulta funis, leads, tarefas e histórico, monta relatórios e faz alterações no CRM quando você pede.

Também traz dois **jobs opcionais**, agendados por systemd:
- **repescagem**: move poucos leads por dia de uma etapa para outra, para disparar um Salesbot em ritmo controlado.
- **concluir-respondidas**: conclui tarefas de "responder o lead" quando uma atendente já respondeu no chat.

Node 20+ · TypeScript · `@modelcontextprotocol/sdk` · Express.

> **English summary.** `kommo-mcp` is a remote MCP server (Streamable HTTP) that connects Claude to the Kommo CRM. It exposes read tools (pipelines, users, custom fields, lead search, lead details, events, tasks, stalled leads, loss reasons, and pipeline reports) and write tools (update lead, bulk update with dry-run, create task, add note), with every write logged. Access is protected by a secret URL path. Two optional systemd jobs are included: a "drip" that moves a few leads per hour between two stages (to trigger a Salesbot without hitting WhatsApp limits), and a nightly job that completes "reply to lead" tasks only when a human agent has already replied in the chat. Both jobs ship disabled and in dry-run mode. Configuration lives in `.env` (secrets and on/off switches) and `config.json` (pipeline and stage IDs, task texts, schedule). Dates are displayed in the America/Sao_Paulo time zone. Docs are in Portuguese; MIT licensed.

---

## Sumário

- [Ferramentas](#ferramentas)
- [Jobs opcionais](#jobs-opcionais)
- [Criar a integração privada no Kommo e gerar o token](#criar-a-integração-privada-no-kommo-e-gerar-o-token)
- [Rodar localmente](#rodar-localmente)
- [Deploy em VPS (systemd + proxy reverso HTTPS)](#deploy-em-vps-systemd--proxy-reverso-https)
- [Adicionar como conector personalizado no Claude](#adicionar-como-conector-personalizado-no-claude)
- [Segurança](#segurança)
- [Estrutura](#estrutura)
- [Autora](#autora)

---

## Ferramentas

Os filtros de funil, etapa, usuário e campo aceitam **ID ou nome**. As datas são exibidas e interpretadas no horário de Brasília (`America/Sao_Paulo`).

### Leitura

| Tool | Para quê |
|---|---|
| `list_pipelines` | Funis com etapas (id, nome, ordem). É o ponto de partida para filtros e movimentações. |
| `list_users` | Usuários (id, nome, ativo). Para filtrar ou atribuir por responsável. |
| `list_custom_fields` | Campos personalizados de leads e contatos, com as opções das listas. |
| `search_leads` | Busca leads por funil, etapa, responsável, criação, atualização, fechamento, tag e texto livre. Lista resumida: padrão 50, máximo 500. |
| `get_lead` | Lead completo: campos, tags, contatos (telefones e e-mails), notas recentes, tarefas e link. |
| `get_lead_events` | Histórico do lead: mudanças de etapa (com as horas em cada etapa), troca de responsável, ligações e tags. Mensagens de chat podem não aparecer (veja a nota abaixo). |
| `list_tasks` | Tarefas por responsável, status e prazo (atrasadas, hoje, amanhã, 7 dias ou intervalo), com o nome do lead. |
| `leads_stalled` | Leads abertos há mais de N horas na etapa atual. Traz resumo por etapa e por responsável. |
| `loss_reasons_report` | Leads perdidos no período, por motivo (quantidade, %, valor) e por responsável. |
| `pipeline_report` | Coorte de leads criados no período: quantos em cada etapa, ganhos e perdidos, conversão por responsável e entradas por etapa. |

### Escrita

Toda escrita grava uma linha JSON em `logs/writes.log`, com data, tool, IDs, antes, depois e o payload enviado.

| Tool | Para quê |
|---|---|
| `update_lead` | Altera um lead: etapa ou funil (inclusive ganho/perdido com motivo), responsável, valor, campos e tags. Retorna o antes e o depois. |
| `bulk_update_leads` | Aplica a mesma alteração em até 50 leads. **`dry_run=true` por padrão**: só mostra o que mudaria. Grava apenas com `dry_run=false`. |
| `create_task` | Cria uma tarefa num lead (prazo, responsável, tipo). |
| `add_note` | Adiciona uma nota de texto a um lead. |

Não existe tool de exclusão, de propósito.

**Mensagens de chat e eventos.** Na API v4 do Kommo, os eventos `incoming_chat_message` e `outgoing_chat_message` têm `entity_type=lead`, mas **não** aparecem quando se filtra eventos por lead. Só aparecem filtrando pelo **contato** (`filter[entity]=contact`). O job `concluir-respondidas` já busca desse jeito.

### Exemplos de pedidos no Claude

- "Quais leads estão parados há mais de 48 h no funil principal? Agrupe por responsável."
- "Relatório de motivos de perda do mês passado, por responsável."
- "Conversão do funil principal nos últimos 30 dias, por responsável."
- "Mova os leads com a tag 'campanha-x' que estão em 'Novo contato' para a etapa 'Em atendimento'." O Claude faz a busca, roda o dry-run, pede confirmação e só então executa.

---

## Jobs opcionais

Os dois jobs rodam como processos curtos chamados por timers do systemd. A cada execução eles leem o `.env` e o `config.json`, então uma mudança vale a partir da próxima execução, sem restart. **Os dois começam desligados (`*_ATIVA=false`) e em simulação (`*_DRY_RUN=true`).**

A configuração fica em dois arquivos:
- **`.env`:** segredos e chaves de liga/desliga.
- **`config.json`:** a estrutura da sua conta. Copie de `config.example.json`, preencha com os IDs reais (use `list_pipelines` para descobrir) e mantenha fora do git.

### Repescagem (`src/jobs/repescagem.ts`)

Move leads de `etapas.repescagem` para `etapas.repescagem_enviada` no funil `pipeline_id`. A entrada na etapa de destino pode disparar um Salesbot que manda a mensagem.

- **Quantos por execução:** em cada execução move `ceil(restante_do_dia / execuções_restantes)`, sem nunca passar de `por_dia`. A contagem fica em `logs/repescagem-state.json`.
- **Ordem:** os leads mais recentes primeiro, com uma pausa de `pausa_entre_leads_seg` entre um e outro.
- **Sem telefone:** lead sem telefone válido (menos de 10 dígitos) ganha a tag `tag_sem_telefone`, é pulado e fica fora das próximas buscas.
- **Janela:** `hora_inicio`, `hora_fim` e `dias_semana` (0 = domingo) ficam no `config.json` e **precisam bater** com o `OnCalendar` do `systemd/kommo-repescagem.timer`.
- **Log:** `logs/repescagem.log`, com uma linha JSON por execução.

### Concluir tarefas respondidas (`src/jobs/concluir-respondidas.ts`)

Roda uma vez por noite. Conclui uma tarefa só quando **todas** as condições abaixo valem:
1. A tarefa está aberta, é de um lead, e o texto, sem espaços nas pontas, é exatamente um dos `textos_tarefa`.
2. O prazo venceu há mais de `vencida_ha_minutos`.
3. Existe mensagem de **saída** enviada por um **usuário do Kommo** (`created_by` > 0) no chat desse lead, depois da criação da tarefa. Mensagens de robô ou Salesbot (`created_by = 0`) não contam.
4. O cliente não escreveu de novo no mesmo segundo da última resposta humana nem depois dela.

O resultado gravado na tarefa é o `texto_resultado`, com `{quando}` trocado por `DD/MM HH:MM`. O log fica em `logs/concluir-respondidas.log`, com os IDs concluídos e os mantidos, cada um com o motivo. O job usa no máximo 5 req/s e conclui em lotes de 50.

---

## Criar a integração privada no Kommo e gerar o token

1. No Kommo, abra **Configurações → Integrações** e clique em **Criar integração**. Escolha **integração privada** (o nome pode variar com o idioma da conta).
2. Dê um nome à integração, por exemplo "MCP Claude", e marque os acessos necessários: leitura e escrita de leads, contatos, tarefas e eventos/notas.
3. Salve. Na aba **Chaves e escopos**, gere o **token de longa duração** e escolha a validade.
4. Copie o token **uma vez só**, direto para o `.env` do servidor (veja [Segurança](#segurança)). Ele dá acesso total à conta, nos limites dos escopos que você marcou.
5. O subdomínio da conta é a parte antes de `.kommo.com` (`https://SUBDOMINIO.kommo.com`) e vai em `KOMMO_SUBDOMAIN`.

O token pertence ao usuário que criou a integração. As escritas feitas pelo MCP aparecem no Kommo como feitas por esse usuário.

---

## Rodar localmente

```bash
npm ci
cp .env.example .env              # preencha KOMMO_SUBDOMAIN e KOMMO_TOKEN
npm run gen-secret                # cole o resultado em MCP_SECRET_PATH
npm run test:kommo                # valida o token: chama list_pipelines e list_users
npm run dev                       # servidor em http://localhost:3010/mcp/<segredo>
npm run test:mcp                  # (com o dev rodando) teste completo pelo HTTP
```

Jobs, em simulação:

```bash
cp config.example.json config.json   # preencha com os IDs da sua conta
npm run build
npm run repescagem -- --dry-run
npm run concluir-respondidas -- --dry-run
```

O `--dry-run` força a simulação mesmo com o job desligado no `.env`.

---

## Deploy em VPS (systemd + proxy reverso HTTPS)

Exemplo para Ubuntu com Node 20+ instalado em `/usr/bin/node`. Os arquivos de exemplo do systemd usam `/var/www/kommo-mcp`; ajuste se usar outro caminho.

**Regra de ouro:** cole um comando por vez, todos numa linha só, e **nunca** escreva o token literalmente na linha de comando (veja [Segurança](#segurança)).

### 1. Usuário do serviço e código

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin kommo-mcp
git clone <URL-DO-SEU-FORK> /var/www/kommo-mcp
cd /var/www/kommo-mcp && npm ci --no-audit --no-fund && npm run build
chown -R kommo-mcp:kommo-mcp /var/www/kommo-mcp/logs
```

O código pertence ao root. O serviço roda como `kommo-mcp` e só consegue escrever em `logs/`.

### 2. `.env` com permissão 640

Cole esta linha **sozinha**, tecle Enter e cole o token. Nada aparece na tela nem fica no histórico:

```bash
read -rsp "Cole o token do Kommo e tecle Enter: " KT; echo
```

Depois troque `minhaempresa` pelo seu subdomínio e rode, um por linha:

```bash
cd /var/www/kommo-mcp && umask 027 && export KT && export SEC=$(node scripts/gen-secret.mjs)
awk 'BEGIN{print "KOMMO_SUBDOMAIN=minhaempresa"; print "KOMMO_TOKEN=" ENVIRON["KT"]; print "MCP_SECRET_PATH=" ENVIRON["SEC"]; print "PORT=3010"; print "HOST=0.0.0.0"; print "REPESCAGEM_ATIVA=false"; print "REPESCAGEM_DRY_RUN=true"; print "TAREFAS_AUTO_ATIVA=false"; print "TAREFAS_AUTO_DRY_RUN=true"}' > .env
unset KT SEC; umask 022
chown root:kommo-mcp .env && chmod 640 .env
awk -F= '/=/{print $1" = "length(substr($0,index($0,"=")+1))" caracteres"}' .env
```

O último comando mostra só o **tamanho** de cada valor, nunca o conteúdo. Se usar os jobs, crie também o `config.json` com as mesmas permissões: `cp config.example.json config.json`, edite, depois `chown root:kommo-mcp config.json && chmod 640 config.json`.

### 3. Serviço systemd

```bash
cp /var/www/kommo-mcp/systemd/kommo-mcp.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now kommo-mcp
journalctl -u kommo-mcp -n 20 --no-pager
```

O log deve mostrar `ouvindo em 0.0.0.0:3010 (endpoint /mcp/***)`, ou o `HOST` que você escolheu. O segredo nunca aparece no log.

### 4. Proxy reverso HTTPS

O Claude exige HTTPS. Use o proxy que preferir (Nginx, Caddy, Nginx Proxy Manager, Traefik) apontando um domínio seu para `http://<ip-do-host>:3010`, com certificado (por exemplo Let's Encrypt). Ajustes importantes:
- **Desligue o buffering e aumente os timeouts.** Algumas tools demoram. No Nginx:
  ```
  proxy_buffering off; proxy_cache off; proxy_read_timeout 300s; proxy_send_timeout 300s;
  ```
- **Não grave a URL completa no access log do proxy,** porque ela contém o segredo. No Nginx: `access_log off;` nesse host.
- **Feche a porta 3010 para a internet.** Libere só para o proxy, por exemplo com `ufw allow from <rede-do-proxy> to any port 3010`. Se o proxy roda no mesmo host fora de Docker, use `HOST=127.0.0.1` no `.env`; assim a porta nem fica exposta.

Teste: `npm run test:mcp -- https://seu-dominio`. Ele também confere que um caminho errado responde 404.

### 5. Jobs (opcional)

```bash
cp /var/www/kommo-mcp/systemd/kommo-repescagem.service /var/www/kommo-mcp/systemd/kommo-repescagem.timer /etc/systemd/system/
cp /var/www/kommo-mcp/systemd/kommo-concluir-respondidas.service /var/www/kommo-mcp/systemd/kommo-concluir-respondidas.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now kommo-repescagem.timer kommo-concluir-respondidas.timer
systemctl list-timers 'kommo-*' --no-pager
cd /var/www/kommo-mcp && sudo -u kommo-mcp /usr/bin/node dist/jobs/repescagem.js --dry-run
cd /var/www/kommo-mcp && sudo -u kommo-mcp /usr/bin/node dist/jobs/concluir-respondidas.js --dry-run
```

Rode os jobs **sempre como `kommo-mcp`**: os scripts se recusam a rodar como root, para não deixar arquivos de log com dono errado. Para ligar, troque `*_ATIVA` para `true`, acompanhe um dia em simulação pelo log e só então troque `*_DRY_RUN` para `false`.

| Ação | Comando |
|---|---|
| Ligar repescagem (em simulação) | `sed -i 's/^REPESCAGEM_ATIVA=.*/REPESCAGEM_ATIVA=true/' /var/www/kommo-mcp/.env` |
| Valer de verdade | `sed -i 's/^REPESCAGEM_DRY_RUN=.*/REPESCAGEM_DRY_RUN=false/' /var/www/kommo-mcp/.env` |
| Parada de emergência | `systemctl stop kommo-repescagem.timer kommo-repescagem.service` |
| Acompanhar | `tail -n 20 /var/www/kommo-mcp/logs/repescagem.log` |

Para o outro job, a lógica é a mesma, com `TAREFAS_AUTO_ATIVA`, `TAREFAS_AUTO_DRY_RUN` e `logs/concluir-respondidas.log`. Usar `sed` aqui é aceitável porque esses valores não são segredo.

### Atualizar

```bash
cd /var/www/kommo-mcp && git pull --ff-only && npm ci --no-audit --no-fund && npm run build && systemctl restart kommo-mcp
```

---

## Adicionar como conector personalizado no Claude

1. Monte a URL: `https://<seu-dominio>/mcp/<MCP_SECRET_PATH>`. Para ver o segredo na VPS, use `grep '^MCP_SECRET_PATH=' /var/www/kommo-mcp/.env | cut -d= -f2-` e depois `clear`.
2. No Claude, vá em **Settings → Connectors → Add custom connector**. O nome e o caminho exatos podem variar conforme o plano.
3. Dê um nome ao conector (ex.: "Kommo") e cole a URL. Não é preciso OAuth: o segredo está no caminho.
4. Numa conversa, ative o conector e teste com "liste os funis do Kommo".

Qualquer outro caminho no servidor responde **404**, sem corpo.

---

## Segurança

- **O token nunca entra no git.** `.env` e `config.json` estão no `.gitignore`. Antes de cada commit, confira com `git status` e `git diff --cached`. Se um token vazar, revogue-o no Kommo na hora e gere outro.
- **Nunca escreva o token na linha de comando**, por exemplo num `sed -i "s/...=TOKEN/"`. Ele ficaria no histórico do shell e visível no `ps`. Use `read -s` mais `awk` com `ENVIRON`, como no passo 2.
- **A URL com o segredo vale como senha.** Quem tiver a URL lê e altera o seu CRM. Não cole em chats, e-mails, documentos, tickets ou prints. Se vazar, gere um `MCP_SECRET_PATH` novo, reinicie o serviço e atualize a URL do conector: a URL antiga passa a dar 404 na hora.
- **Permissão do `.env`: `root:kommo-mcp` com `chmod 640`.** O serviço lê, e nenhum outro usuário da máquina lê. O `config.json` segue o mesmo padrão.
- **Os logs não contêm o token nem o segredo.** No log do servidor a rota aparece como `/mcp/***`. Desligue também o access log do proxy para esse host.
- **Os jobs começam desligados e em dry-run.** `REPESCAGEM_ATIVA=false`, `REPESCAGEM_DRY_RUN=true`, `TAREFAS_AUTO_ATIVA=false` e `TAREFAS_AUTO_DRY_RUN=true`. Ligue um de cada vez, acompanhe o log em simulação e só depois grave de verdade.
- **Escritas em massa têm freio.** `bulk_update_leads` faz dry-run por padrão, o limite é de 50 leads por chamada, toda escrita vai para `logs/writes.log` e não existe tool de exclusão.
- **O servidor roda com o mínimo de privilégios.** Usuário de sistema sem shell, `ProtectSystem=strict`, gravação só em `logs/`, porta 3010 fechada para a internet e comparação do segredo em tempo constante.
- **Limite da API do Kommo.** O cliente limita a 6 req/s (os jobs usam 5) e faz retry com backoff em 429 e 5xx.

---

## Estrutura

```
src/
  index.ts              Express + Streamable HTTP (stateless), segredo na URL, 404 no resto
  server.ts             Cria o McpServer e registra as tools
  config.ts             Leitura e validação do .env
  kommo/client.ts       HTTP do Kommo: fila de 6 req/s, retry/backoff, paginação
  kommo/meta.ts         Cache de 10 min (funis, usuários, campos, motivos, tipos de tarefa) + resolução de nomes
  kommo/format.ts       Respostas enxutas
  tools/                read.ts, reports.ts, write.ts
  jobs/jobConfig.ts     Leitura e validação do config.json
  jobs/repescagem.ts    Job de repescagem
  jobs/concluir-respondidas.ts  Job de conclusão de tarefas respondidas
  util/                 Datas (America/Sao_Paulo) e log de escritas
scripts/                gen-secret, test-kommo, test-mcp
systemd/                Units de exemplo (servidor e jobs)
config.example.json     Modelo do config.json
.env.example            Modelo do .env
```

## Autora

**Ariana Miranda**: [github.com/AripMiranda](https://github.com/AripMiranda)

## Licença

[MIT](LICENSE)
