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
import fs from "node:fs";
import path from "node:path";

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


// --- Caixa de entrada: armazenamento simples em arquivo JSON ---
// ATENÇÃO Render Free: disco efêmero, some em redeploy. Produção: Postgres (DATABASE_URL) ou disco pago.
const DATA_FILE = process.env.DATA_FILE || path.join(process.cwd(), "inbox-data.json");
let db = { messages: [], contacts: [] };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch {}
const save = () => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch(e){ console.error("[inbox] salvar", e.message); } };
let pool=null;
if(process.env.DATABASE_URL){ const {default:pg}=await import("pg"); pool=new pg.Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});
 await pool.query("CREATE TABLE IF NOT EXISTS inbox_messages(id TEXT PRIMARY KEY,data JSONB NOT NULL,ts BIGINT NOT NULL)");
 await pool.query("CREATE TABLE IF NOT EXISTS inbox_contacts(wa_id TEXT PRIMARY KEY,data JSONB NOT NULL)");
 const r=await pool.query("SELECT data FROM inbox_messages ORDER BY ts"); db.messages=r.rows.map(x=>x.data);
 const rc=await pool.query("SELECT data FROM inbox_contacts"); db.contacts=rc.rows.map(x=>x.data);
 console.log("[inbox] Postgres ligado,",db.messages.length,"mensagens,",db.contacts.length,"contatos"); }
db.contacts ??= [];
function storeMessage(m){ if(!db.messages.some(x=>x.id===m.id)){ db.messages.push(m); save(); if(pool) pool.query("INSERT INTO inbox_messages(id,data,ts) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",[m.id,JSON.stringify(m),m.ts]).catch(e=>console.error("[inbox] pg",e.message)); } }
function updateMessage(m){ save(); if(pool) pool.query("UPDATE inbox_messages SET data=$2 WHERE id=$1",[m.id,JSON.stringify(m)]).catch(e=>console.error("[inbox] pg update",e.message)); }
function storeContact(c){ const i=db.contacts.findIndex(x=>x.wa_id===c.wa_id); if(i>=0) db.contacts[i]={...db.contacts[i],...c}; else db.contacts.push(c); save();
 if(pool) pool.query("INSERT INTO inbox_contacts(wa_id,data) VALUES($1,$2) ON CONFLICT(wa_id) DO UPDATE SET data=EXCLUDED.data",[c.wa_id,JSON.stringify(db.contacts.find(x=>x.wa_id===c.wa_id))]).catch(e=>console.error("[inbox] pg contato",e.message)); }
function normalizePhone(raw){ let d=String(raw||"").replace(/\D/g,""); if(d.startsWith("0")) d=d.slice(1);
 if(d.length===10||d.length===11) d="55"+d; return /^55\d{10,11}$/.test(d)?d:null; }

// --- Transcrição automática de áudio ---
// Sem chave no chat: Diego cola a chave gratuita (Groq) direto no Render em
// TRANSCRIBE_API_KEY. Opcional: TRANSCRIBE_BASE_URL / TRANSCRIBE_MODEL
// (qualquer API compatível com OpenAI /audio/transcriptions).
const TRANSCRIBE_API_KEY=process.env.TRANSCRIBE_API_KEY||"";
const TRANSCRIBE_BASE_URL=(process.env.TRANSCRIBE_BASE_URL||"https://api.groq.com/openai/v1").replace(/\/$/,"");
const TRANSCRIBE_MODEL=process.env.TRANSCRIBE_MODEL||"whisper-large-v3-turbo";
async function fetchMedia(mediaId){ const meta=await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${mediaId}`,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}});
 if(!meta.ok) throw new Error("media meta "+meta.status); const j=await meta.json();
 const file=await fetch(j.url,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}});
 if(!file.ok) throw new Error("media file "+file.status);
 return {buffer:Buffer.from(await file.arrayBuffer()),mime:j.mime_type||"audio/ogg"}; }
async function transcribeMessage(m){
 if(!m.media_id||m.transcript) return;
 if(!TRANSCRIBE_API_KEY){ m.transcript_status="sem_chave"; updateMessage(m); return; }
 try{ m.transcript_status="transcrevendo"; updateMessage(m);
  const {buffer,mime}=await fetchMedia(m.media_id);
  const ext=(mime.split("/")[1]||"ogg").split(";")[0];
  const form=new FormData();
  form.append("file",new Blob([buffer],{type:mime}),`audio.${ext}`);
  form.append("model",TRANSCRIBE_MODEL); form.append("language","pt");
  const r=await fetch(`${TRANSCRIBE_BASE_URL}/audio/transcriptions`,{method:"POST",headers:{Authorization:`Bearer ${TRANSCRIBE_API_KEY}`},body:form});
  if(!r.ok) throw new Error("transcrição "+r.status+" "+(await r.text()).slice(0,200));
  const j=await r.json(); m.transcript=(j.text||"").trim(); m.transcript_status=m.transcript?"ok":"vazia";
 }catch(e){ console.error("[transcrição]",m.id,e.message); m.transcript_status="erro"; }
 updateMessage(m);
}

const app = express();
app.use((req,res,next)=>req.path==="/webhook"?next():express.json({limit:"1mb"})(req,res,next));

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
        const contact=(value.contacts||[]).find(c=>c.wa_id===message.from);
        const stored={id:message.id, wa_id:message.from, name:contact?.profile?.name||"", direction:"in", type:message.type, text:message.text?.body||message.image?.caption||message.document?.caption||`[${message.type}]`,media_id:message[message.type]?.id||"",mime:message[message.type]?.mime_type||"", ts:Number(message.timestamp)*1000||Date.now(), status:"received"};
        storeMessage(stored);
        if(message.type==="audio") transcribeMessage(stored);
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
    const detail=await res.text(); console.error("[envio] falhou", res.status, detail);
    let code=null,msg=""; try{ const e=JSON.parse(detail).error; code=e?.code; msg=e?.message||""; }catch{}
    return {error:{status:res.status,code,message:msg,detail:detail.slice(0,500)}};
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


// --- Login simples (senha única da loja em INBOX_PASSWORD, cookie assinado) ---
const INBOX_PASSWORD = process.env.INBOX_PASSWORD || "";
function sessionToken(){ return crypto.createHmac("sha256", INBOX_PASSWORD||"sem-senha").update("mercado-musical-inbox").digest("hex"); }
function authed(req){ return INBOX_PASSWORD && (req.headers.cookie||"").includes("inbox="+sessionToken()); }
app.post("/api/login",(req,res)=>{
  if(!INBOX_PASSWORD) return res.status(503).json({error:"INBOX_PASSWORD não configurada no servidor"});
  const ok = crypto.timingSafeEqual(Buffer.from(String(req.body?.password||"").padEnd(64).slice(0,64)), Buffer.from(INBOX_PASSWORD.padEnd(64).slice(0,64)));
  if(!ok) return res.status(401).json({error:"senha incorreta"});
  res.setHeader("Set-Cookie",`inbox=${sessionToken()}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`);
  res.json({ok:true});
});
app.get("/api/conversations",(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  // áudios antigos sem transcrição: tenta de novo quando a caixa abre (se houver chave)
  if(TRANSCRIBE_API_KEY) for(const m of db.messages) if(m.direction==="in"&&m.type==="audio"&&!m.transcript&&m.transcript_status!=="transcrevendo") transcribeMessage(m);
  const by={};
  for(const c of db.contacts) by[c.wa_id]={wa_id:c.wa_id,name:c.name||"",messages:[],created_ts:c.created_ts||0};
  for(const m of db.messages){ (by[m.wa_id]??={wa_id:m.wa_id,name:m.name,messages:[]}).messages.push(m); if(m.name&&!by[m.wa_id].name) by[m.wa_id].name=m.name; }
  const list=Object.values(by).map(c=>({...c,last:c.messages.at(-1)||null})).sort((a,b)=>(b.last?.ts||b.created_ts||0)-(a.last?.ts||a.created_ts||0));
  res.json(list);
});
app.post("/api/conversations",(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  const wa_id=normalizePhone(req.body?.phone);
  if(!wa_id) return res.status(400).json({error:"Telefone inválido. Digite DDD + número, ex.: 41 99999-9999."});
  const name=String(req.body?.name||"").trim().slice(0,80);
  storeContact({wa_id,name,created_ts:Date.now()});
  res.json({wa_id,name});
});
app.post("/api/reply",async(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  const {wa_id,text,author}=req.body||{};
  if(!wa_id||!text) return res.status(400).json({error:"wa_id e text obrigatórios"});
  const data=await sendText(wa_id,text);
  if(!data||data.error){ const code=data?.error?.code;
    const foraJanela=[131047,131051,470].includes(code);
    return res.status(502).json({error:foraJanela
      ?"Fora da janela de 24h: a Meta só deixa iniciar conversa com template aprovado (e forma de pagamento ativa). Peça pro cliente chamar a loja primeiro ou aprove um template."
      :"A Meta recusou o envio"+(data?.error?.message?": "+data.error.message:"")+(code?` (código ${code})`:""),code}); }
  const m={id:data.messages?.[0]?.id||("local-"+Date.now()),wa_id,name:"",direction:"out",type:"text",text,ts:Date.now(),status:"sent",author:author||"loja"};
  storeMessage(m); res.json(m);
});
app.get("/api/media/:id",async(req,res)=>{ if(!authed(req)) return res.status(401).end();
 const meta=await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${req.params.id}`,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}}); if(!meta.ok) return res.status(502).end();
 const j=await meta.json(); const file=await fetch(j.url,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}}); if(!file.ok) return res.status(502).end();
 res.setHeader("Content-Type",j.mime_type||"application/octet-stream");
 if(req.query.download){ const ext=(j.mime_type||"").split("/")[1]?.split(";")[0]||"bin"; res.setHeader("Content-Disposition",`attachment; filename="whatsapp-${req.params.id}.${ext}"`); }
 res.send(Buffer.from(await file.arrayBuffer())); });
app.post("/api/media",express.raw({type:"*/*",limit:"16mb"}),async(req,res)=>{ if(!authed(req)) return res.status(401).json({error:"login"});
 const {wa_id,author,caption}=req.query; const mime=req.get("content-type")||"application/octet-stream";
 const kind=mime.startsWith("image/")?"image":mime.startsWith("audio/")?"audio":"document";
 const form=new FormData(); form.append("messaging_product","whatsapp"); form.append("type",mime);
 form.append("file",new Blob([req.body],{type:mime}),"arquivo");
 const up=await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/media`,{method:"POST",headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`},body:form});
 if(!up.ok) return res.status(502).json({error:"upload recusado",detail:await up.text()});
 const mediaId=(await up.json()).id;
 const payload={messaging_product:"whatsapp",to:wa_id,type:kind,[kind]:{id:mediaId,...(kind!=="audio"&&caption?{caption}:{})}};
 const sent=await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`,{method:"POST",headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`,"Content-Type":"application/json"},body:JSON.stringify(payload)});
 if(!sent.ok) return res.status(502).json({error:"envio recusado",detail:await sent.text()});
 const data=await sent.json(); const m={id:data.messages?.[0]?.id||("local-"+Date.now()),wa_id,name:"",direction:"out",type:kind,text:caption||`[${kind}]`,media_id:mediaId,mime,ts:Date.now(),status:"sent",author:author||"loja"};
 storeMessage(m); res.json(m); });
app.get("/",(_req,res)=>res.sendFile(path.join(process.cwd(),"public","index.html")));
app.use(express.static(path.join(process.cwd(),"public")));

app.listen(Number(PORT), () => {
  console.log(`[webhook] ouvindo na porta ${PORT} — GET /webhook e POST /webhook prontos`);
  console.log(`[webhook] phone_number_id=${PHONE_NUMBER_ID} graph=${GRAPH_API_VERSION}`);
});
