# Webhook — WhatsApp Cloud API (migração direta, Meta)

Loja Mercado Musical Curitiba — (41) 3246-5900 — phone_number_id `2275498019214888`.

**Status: esqueleto pronto, NÃO conectado.** Nenhum token real, nenhuma URL pública e
nenhum cadastro na Meta foram feitos aqui. Só o código do servidor.

## Arquivos

- `server.js` — GET `/webhook` (verificação da Meta), POST `/webhook` (recebe mensagens,
  valida `X-Hub-Signature-256` com o App Secret, responde 200 antes de processar),
  `sendText()` e `sendTemplate()` para a Graph API v22.0, GET `/health`.
- `package.json` — dependência única: `express`.
- `.env.example` — variáveis necessárias, sem valores reais. Copiar para `.env`.

## Rodar local (teste)

```bash
cd whatsapp-api-webhook
npm install
cp .env.example .env   # preencher VERIFY_TOKEN, WHATSAPP_TOKEN, APP_SECRET, WABA_ID
npm start
# Testar a verificação (simulando a Meta):
# curl "http://localhost:3000/webhook?hub.mode=subscribe&hub.verify_token=<SEU_TOKEN>&hub.challenge=teste123"
# Deve devolver: teste123
```

## Colocar no ar (antes de qualquer migração)

O servidor precisa de uma **URL pública HTTPS com certificado válido** (a Meta recusa
certificado autoassinado). Opções: VPS com Nginx + Let's Encrypt, ou túnel (ex.: Cloudflare
Tunnel) apontando para este servidor. A URL cadastrada na Meta é `https://<seu-domínio>/webhook`.

## O que NÃO fazer ainda

- Não apagar a conta do WhatsApp Business no celular da loja.
- Não registrar o número de novo na API.
- Não ligar resposta automática: `handleIncomingMessage()` hoje só registra a mensagem.
  A automação só é ligada depois do teste aprovado pelo Diego (ver o guia
  `direct-meta-migration-guide.md`).
