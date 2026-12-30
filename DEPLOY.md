# 🚀 Guia de Implantação e Operação — ZapAI (Multi-Tenant SaaS)

> **Arquitetura Oficial:**
> - 🟢 **Frontend (SPA React 19 + Vite)** → [Vercel](https://vercel.com)
> - 🟡 **Backend (API REST + SSE + Webhook Meta + Billing)** → [Railway](https://railway.app) ou [Render](https://render.com)
> - 🔵 **Banco de Dados (PostgreSQL + pgvector + Supabase Auth)** → [Supabase](https://supabase.com)
> - 🟣 **Motor de IA & RAG** → Google Gemini API (`gemini-3.5-flash-lite`, fallback `gemini-2.5-flash`, embeddings `gemini-embedding-001` em 768 dimensões)
> - 💬 **Mensageria Oficial** → Meta Cloud API WhatsApp v20.0 (Graph API)
> - 💳 **Cobrança** → Stripe (`CREDIT_CARD` recorrente) e/ou Asaas (`PIX`, `BOLETO`, `CREDIT_CARD`)

---

## 1. Pré-requisitos

1. **Conta no GitHub** com o repositório do ZapAI configurado.
2. **Conta no Supabase** (com PostgreSQL + pgvector + Auth).
3. **Conta no Google AI Studio** com chave de API do Gemini ativa.
4. **Conta no Meta for Developers** com App Business e produto WhatsApp Cloud API.
5. **Conta no Railway ou Render** para hospedagem persistente da API Express.
6. **Conta na Vercel** para hospedagem do frontend (`frontend/`).
7. **Provedor SMTP transacional** (Resend, Postmark ou Amazon SES) + provedor de pagamento (**Stripe** e/ou **Asaas**).

---

## 2. Banco de Dados (Supabase) e Ordem Exata de Migrações

> ⚠️ **Regra Crítica:** Nunca execute `scripts/00-baseline-schema.sql` em um banco existente em produção. Escolha o caminho conforme o estado do projeto:

### Cenário A — Banco Novo (Instalação Limpa / Staging)
Execute no **Supabase SQL Editor** na ordem:
1. `scripts/00-baseline-schema.sql` (cria todas as tabelas alinhadas ao schema de produção com `bigint` em `users_whatsapp`/`messages`, `uuid` em `tenants`/`users`/`knowledge_base`, `billing_invoices`, `billing_webhook_events`, `ai_usage`, `account_registrations`, `account_profiles`, `whatsapp_message_processing`, índice vetorial HNSW, RPCs e bloqueio RLS/grants `REVOKE ALL` contra `anon`/`authenticated`).

### Cenário B — Banco Existente em Produção (Upgrade Seguro)
1. **Faça snapshot/backup manual** no painel do Supabase antes de executar qualquer DDL.
2. Se estiver aplicando as migrações incrementais do zero sobre tabelas legadas, respeite a ordem:
   1. `scripts/migration-multitenant.sql`
   2. `scripts/migration-whatsapp-idempotency.sql`
   3. `scripts/migration-account-registration.sql`
   4. `scripts/migration-ai-quotas.sql`
   5. `scripts/migration-billing-and-plans.sql`
   6. `scripts/migration-tenant-integrity.sql` (auditando duplicações antes e rodando `VALIDATE CONSTRAINT` depois)
   7. `scripts/migration-go-live-hardening.sql` (endurecimento final: RLS + `REVOKE ALL`, policies legadas removidas, `whatsapp_message_processing`, `billing_webhook_events`, índice HNSW, quotas `150/600/1500/3000/6000` e constraints de `status_kanban`/`billing_invoices`).
3. Em bancos onde as etapas anteriores já foram aplicadas, execute `scripts/migration-go-live-hardening.sql` no SQL Editor:
   - **Migration 1 (`go_live_additive_hardening`)**: RLS + `REVOKE ALL`, tabelas `whatsapp_message_processing` e `billing_webhook_events`, HNSW em `knowledge_base`, quotas `150/600/1500/3000/6000` e RPCs endurecidas.
   - **Migration 2 (`go_live_policies_and_constraints`)**: `DROP POLICY` das policies legadas (`"dentistai_messages_all"`, `"dentistai_patients_all"`, já neutralizadas via `ALTER POLICY ... TO service_role USING (false) WITH CHECK (false)`) e atualização das check constraints `patients_status_kanban_check` (incluindo `'Finalizado'`, `'Convertido'`, `'Resolvido'`) e `billing_invoices_status_check` (incluindo `'failed'`). *(Nota: caso o projeto já tenha rodado `go_live_additive_hardening` + `go_live_neutralize_legacy_policies`, o código Node possui fallback automático até que Migration 2 seja rodada manualmente no SQL Editor.)*
4. **Reindexação RAG obrigatória (`text-embedding-004` → `gemini-embedding-001`)**:
   ```bash
   node scripts/reindex-knowledge-embeddings.cjs
   ```
   O script re-gera os vetores de `public.knowledge_base` usando `gemini-embedding-001` com `outputDimensionality: 768` e valida a RPC `match_knowledge` (HTTP 200).
5. **Verificação pós-migração (Read-Only)**: confirme que chamadas REST com `SUPABASE_ANON_KEY` retornam `401`/`403` para `users_whatsapp`, `messages`, `knowledge_base`, `whatsapp_message_processing`, `billing_webhook_events` e `POST /rest/v1/rpc/match_knowledge`.

---

### Fila durável do WhatsApp

Para quem já opera o WhatsApp pelo ZapAI, a fila usa o canal Meta, o webhook e as credenciais já configurados. A tabela `whatsapp_message_processing` é a base da idempotência existente. O código da fila acrescenta colunas a essa tabela e cria `whatsapp_turns` para os turnos e `whatsapp_outbox` para a retomada e a conciliação dos envios.

Para ativar essa versão em uma instalação existente, a sequência específica da fila é `scripts/migration-whatsapp-durable-inbox.sql`, `scripts/migration-whatsapp-durable-outbox.sql` e `WHATSAPP_DURABLE_QUEUE=true`. O processo de `npm start` inicia os consumidores. Faça a troca com todas as réplicas do webhook na mesma configuração, após drenar o trabalho já aceito pelo fluxo em memória. Verifique `/health/ready` depois da troca. Os registros legados sem payload preservado continuam disponíveis para auditoria. A recuperação automática começa com os eventos aceitos pela fila durável. Antes de um rollback, drene ou acompanhe as entradas e saídas já persistidas.

- O webhook confirma HTTP 200 após persistir o lote e devolve 503 se o armazenamento falhar. Eventos de números sem tenant configurado são reconhecidos e ignorados.
- Cada contato tem um turno em execução por vez. Um processo interrompido libera o turno para retomada quando a reserva expira. O processamento recupera o plano de saída já gravado e pula balões aceitos. O enriquecimento de memória e o avanço do Kanban são efeitos do processo ativo e podem faltar após uma interrupção.
- HTTP 429 da Meta permite nova tentativa automática em envios do bot, com limite de tentativas. Em timeout, queda de conexão ou resposta de erro ambígua, o worker aguarda confirmação por até dois minutos. Depois desse prazo sinaliza envio sem confirmação e cancela balões pendentes desse turno. Um callback tardio pode conciliar o balão individual no CRM.
- No envio humano, o painel mantém o mesmo `requestId` enquanto o atendente repete a tentativa no mesmo formulário. Clientes da API podem informar esse UUID no corpo de `POST /api/patients/:id/send`. O envio humano pausa o bot antes de iniciar e espera uma saída automática que já esteja em andamento. Depois de um envio inconclusivo, confira a conversa no WhatsApp antes de gerar uma nova tentativa.
- Use `whatsapp_turns` para acompanhar a idade da fila e reservas expiradas. Consulte `whatsapp_outbox.state` para aceitação e `delivery_status` para entrega. As notificações do painel linkam falhas e envios sem confirmação ao contato. O payload bruto de entrada é limpo ao concluir o turno. O texto de saída é limpo após aceitação ou rejeição definitiva, e pode ficar retido em um envio sem confirmação para permitir conciliação tardia.

O WAMID e o campo `biz_opaque_callback_data` correlacionam callbacks ao balão enviado. Valide essa correlação com tráfego de homologação antes de ativar no canal de produção. [Referência da Meta para status de mensagem](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status/).

---

## 3. Supabase Auth, SMTP e URLs de Retorno

1. **Authentication → URL Configuration**:
   - **Site URL**: `https://seu-dominio-oficial.com.br`
   - **Redirect URLs**: inclua a URL exata de `AUTH_REDIRECT_URL` (ex: `https://seu-dominio-oficial.com.br/auth/confirmacao`).
2. **Authentication → Emails → SMTP Settings**:
   - Configure SMTP próprio com SPF/DKIM/DMARC verificados (o SMTP padrão do Supabase tem limite rígido e não entrega confiavelmente a usuários externos).
   - Os templates HTML oficiais estão em `templates/auth/` e podem ser republicados via `node --use-system-ca scripts/update-auth-email-design.cjs` (requer `SUPABASE_ACCESS_TOKEN` válido).
3. **Authentication → Sign In / Providers**:
   - Mantenha **Email** ativo com **Confirm email** habilitado.
   - Para login com Google, preencha `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` (cadastrando o callback do Supabase no Google Cloud) ou ative pelo painel Auth.
4. Para sincronizar via API de gerenciamento após definir `FRONTEND_URL` e `AUTH_REDIRECT_URL` de produção:
   ```bash
   node --use-system-ca scripts/activate-account-registration.cjs
   ```

---

## 4. Implantação do Backend (Railway / Render)

### 4.1 — Configuração do Serviço
- **Root Directory**: `/`
- **Start Command**: `npm start` (`node src/index.js`)
- **Node.js**: **20.x** ou **22.x LTS** (1 instância recomendada enquanto debounce/SSE estiverem em memória).

### 4.2 — Variáveis de Ambiente Obrigatórias no Backend
Configure todas as variáveis abaixo (base completa comentada em `.env.example`):

| Variável | Descrição |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `3001` (ou porta injetada pelo Railway) |
| `FRONTEND_URL` | Origem exata do frontend para CORS e links de retorno |
| `BACKEND_PUBLIC_URL` | URL pública HTTPS do backend (usada para exibir webhooks no painel) |
| `TRUST_PROXY` | IPs/CIDRs dos proxies confiáveis do Railway (nunca `true` irrestrito) |
| `JWT_SECRET` | Chave secreta de 32+ bytes hex para assinatura JWT |
| `SUPABASE_URL` | URL do projeto Supabase |
| `SUPABASE_SERVICE_KEY` | Chave `service_role` (apenas backend) |
| `SUPABASE_ANON_KEY` | Chave pública `anon` (servida em `/api/auth/config` para Supabase Auth) |
| `AUTH_REDIRECT_URL` | `https://seu-dominio-oficial.com.br/auth/confirmacao` |
| `GEMINI_API_KEY` | Chave da Google Gemini API |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODEL` | `gemini-2.5-flash` |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-001` |
| `EMBEDDING_DIMENSIONS` | `768` |
| `META_VERIFY_TOKEN` | Token secreto de verificação GET do webhook Meta |
| `META_APP_SECRET` | App Secret da Meta para assinatura HMAC SHA-256 (obrigatório em prod) |
| `BILLING_PROVIDER` | `stripe` ou `asaas` |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | Obrigatórias se `BILLING_PROVIDER=stripe` |
| `ASAAS_API_KEY` / `ASAAS_ENVIRONMENT` / `ASAAS_WEBHOOK_TOKEN` | Obrigatórias se `BILLING_PROVIDER=asaas` |
| `SUPPORT_WHATSAPP_NUMBER` | Número oficial de suporte (`5511962566086`) |
| `AI_DISABLED` | `false` (`true` atua como kill switch imediato de IA) |
| `ENABLE_ADMIN_SEED` | `false` (proibido em produção) |

> Nunca habilite `TEST_MODE=true` em produção (a aplicação aborta na inicialização se `NODE_ENV=production` e `TEST_MODE=true`).

### 4.3 — Health Check e Webhooks
- `GET https://<backend>/health` → retorna `{ "status": "ok", "database": "connected" }`
- `GET https://<backend>/health/ready` → retorna HTTP `200` somente com Supabase acessível (`503` se falhar)
- **Meta WhatsApp Webhook**: `https://<backend>/webhook/whatsapp` (ou `/webhook`) — assinar campo `messages` com `META_VERIFY_TOKEN`.
- **Stripe Webhook**: `https://<backend>/api/billing/webhooks/stripe`
- **Asaas Webhook**: `https://<backend>/api/billing/webhooks/asaas`

---

## 5. Implantação do Frontend (Vercel)

1. Conecte o repositório na Vercel com **Root Directory**: `frontend` (preset **Vite**).
2. Defina a variável de ambiente obrigatória:
   - `VITE_API_URL=https://<seu-backend-railway>` (sem barra final).
   > Sem `VITE_API_URL`, chamadas `/api/*` caem no rewrite SPA de `frontend/vercel.json`.
3. Alinhe domínio canônico em `frontend/index.html`, `frontend/public/robots.txt` e `frontend/public/sitemap.xml`.
4. `frontend/vercel.json` aplica headers de segurança (`nosniff`, `DENY`, `Referrer-Policy`, `Permissions-Policy`) e `X-Robots-Tag: noindex, nofollow` nas rotas privadas (`/painel/*`, `/admin/*`, `/login`, `/cadastro`, `/auth/confirmacao`).

---

## 6. Backups, Monitoramento e Operação Contínua

- **Backups / Restore**: Configure backups diários (ou PITR no plano Supabase Pro) e ensaie periodicamente a restauração em projeto staging antes de escalar tráfego pago.
- **Alertas**: Monitore `/health/ready` com checagem externa (UptimeRobot/Better Stack), logs estruturados de erro no Railway e consumo diário em `public.ai_usage` + faturas em `public.billing_invoices` / `public.billing_webhook_events`.
- **Handoff & Opt-out**: Caso o cliente envie palavras de opt-out/handoff ou o operador responda pelo painel, `is_ai_active` é desativado e revalidado antes de cada envio automático.
