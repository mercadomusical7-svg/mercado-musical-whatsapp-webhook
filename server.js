// Webhook da Cloud API do WhatsApp — Loja Mercado Musical Curitiba
// Migração DIRETA na Meta (sem coexistência, sem parceiro/BSP).
// NÃO contém nenhum token, segredo ou credencial real.
// Tudo vem de variáveis de ambiente (.env). Nunca commitar o .env.
//
// Como rodar:
//   npm install
//   cp .env.example .env   # preencher com os valores reais, em cofre seguro
//   npm start              # escuta na porta PORT (padrão 3000)
// A URL pública HTTPS (ex.: https://seu-servidor/webhook) é cadastrada
// no painel do Meta App (WhatsApp > Configuração > Webhook).
//
// Variáveis:
//   VERIFY_TOKEN        string escolhida por você, igual à do painel da Meta
//   WHATSAPP_TOKEN      token permanente de System User (nunca o temporário de 24h)
//   PHONE_NUMBER_ID     2275498019214888 (fixo da loja, já confirmado)
//   WABA_ID             ID da conta "Loja Mercado Musical Curitiba" (anotar no Gerenciador)
//   APP_SECRET          App Secret do Meta App (App Dashboard > Configurações > Básico)
//   GRAPH_API_VERSION   v22.0 (usar a vigente no dia; v21.0+ exigido aqui)

import express from "express";
import crypto from "node:crypto";

const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  APP_SECRET,
  PHONE_NUMBER_ID = "2275498019214888",
  GRAPH_API_VERSION = "v22.0",
  PORT = "3000",
} = process.env;

if (!VERIFY_TOKEN) console.warn("[aviso] VERIFY_TOKEN não definido — a verificação da Meta vai falhar.");
if (!WHATSAPP_TOKEN) console.warn("[aviso] WHATSAPP_TOKEN não definido — o envio de mensagens vai falhar.");
if (!APP_SECRET) console.warn("[aviso] APP_SECRET não definido — a validação de assinatura vai ser pulada (não usar em produção).");

const app = express();

// A Meta assina o POST com HMAC-SHA256 do corpo cru, usando o App Secret.
// Por isso o corpo precisa chegar cru aqui; o parse de JSON é feito depois.
app.use("/webhook", express.raw({ type: "application/json" }));

// ---------------------------------------------------------------------------
// GET /webhook — verificação da Meta (quando você cadastra o webhook no painel)
// A Meta chama: ?hub.mode=subscribe&hub.verify_token=<seu token>&hub.challenge=<código>
// Se o token conferir, devolvemos o challenge. Senão, 403.
// ---------------------------------------------------------------------------
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token && token === VERIFY_TOKEN) {
    console.log("[webhook] verificação OK");
    return res.status(200).send(challenge);
  }
  console.warn("[webhook] verificação recusada", { mode, tokenOk: token === VERIFY_TOKEN });
  return res.sendStatus(403);
});

// ---------------------------------------------------------------------------
// Validação da assinatura X-Hub-Signature-256
// ---------------------------------------------------------------------------
function isValidSignature(rawBody, signatureHeader) {
  if (!APP_SECRET) return true; // só para teste local; em produção APP_SECRET é obrigatório
  if (!signatureHeader) return false;
  const expected = `sha256=${crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// POST /webhook — eventos da Meta (mensagens, status, etc.)
// Regra de ouro: responder 200 IMEDIATAMENTE e processar depois.
// Se demorar, a Meta reenvia o evento.
// ---------------------------------------------------------------------------
app.post("/webhook", (req, res) => {
  if (!isValidSignature(req.body, req.get("X-Hub-Signature-256"))) {
    console.warn("[webhook] assinatura inválida — evento descartado");
    return res.sendStatus(401);
  }
  res.sendStatus(200); // responde primeiro

  let body;
  try {
    body = JSON.parse(req.body.toString("utf8"));
  } catch (err) {
    console.error("[webhook] corpo JSON inválido", err);
    return;
  }

  // Loga o evento cru para conferência (em produção, trocar por log estruturado)
  console.log("[webhook] evento recebido:", JSON.stringify(body).slice(0, 5000));

  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const value = change.value ?? {};

      for (const message of value.messages ?? []) {
        console.log("[mensagem] de:", message.from, "| tipo:", message.type, "| id:", message.id);
        // Aqui entra a lógica da Muse: qualificar, responder, etc.
        // Exemplo: se for texto, o corpo está em message.text?.body
        // NÃO responder automaticamente aqui até o teste ser aprovado pelo Diego.
        handleIncomingMessage({ from: message.from, message, metadata: value.metadata });
      }

      for (const status of value.statuses ?? []) {
        console.log("[status] mensagem", status.id, "->", status.status, "| para:", status.recipient_id);
      }
    }
  }
});

// Ponto de integração com a lógica de atendimento (Rock / SDR).
// Hoje só registra; a resposta automática é ligada depois do teste aprovado.
function handleIncomingMessage({ from, message }) {
  const text = message.type === "text" ? message.text?.body : `[${message.type}]`;
  console.log(`[atendimento] ${from}: ${text}`);
}

// ---------------------------------------------------------------------------
// Enviar mensagem de texto — Graph API
// POST https://graph.facebook.com/v22.0/2275498019214888/messages
// Dentro da janela de 24h após a mensagem do cliente: texto livre.
// Fora da janela: só template aprovado (usar sendTemplate, abaixo).
// ---------------------------------------------------------------------------
export async function sendText(to, text) {
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "text",
      text: { preview_url: false, body: text },
    }),
  });
  if (!res.ok) {
    console.error("[envio] falhou", res.status, await res.text());
    return null;
  }
  const data = await res.json();
  console.log("[envio] ok, message id:", data.messages?.[0]?.id);
  return data;
}

// Enviar template aprovado (para iniciar conversa fora da janela de 24h).
export async function sendTemplate(to, templateName, languageCode = "pt_BR", components = []) {
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: { name: templateName, language: { code: languageCode }, components },
    }),
  });
  if (!res.ok) {
    console.error("[envio template] falhou", res.status, await res.text());
    return null;
  }
  return res.json();
}

// Saúde do servidor (para conferir que está no ar antes de cadastrar na Meta)
app.get("/health", (_req, res) => res.json({ ok: true, phone_number_id: PHONE_NUMBER_ID }));

app.listen(Number(PORT), () => {
  console.log(`[webhook] ouvindo na porta ${PORT} — GET /webhook e POST /webhook prontos`);
  console.log(`[webhook] phone_number_id=${PHONE_NUMBER_ID} graph=${GRAPH_API_VERSION}`);
});
