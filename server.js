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
import { pathToFileURL } from "node:url";
import { decideRock, welcomeText } from "./rock-auto.js";

const GRAPH_BASE_URL=(process.env.GRAPH_BASE_URL||"https://graph.facebook.com").replace(/\/$/,"");
const ROCK_AUTO_ENABLED=process.env.ROCK_AUTO_ENABLED!=="false";
const ROCK_WELCOME_ONLY=process.env.ROCK_WELCOME_ONLY==="true";
const ROCK_AUTO_DELAY_MS=Number(process.env.ROCK_AUTO_DELAY_MS||3500);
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
let db = { messages: [], contacts: [], reads: {} };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch {}
const save = () => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch(e){ console.error("[inbox] salvar", e.message); } };
let pool=null;
if(process.env.DATABASE_URL){ const {default:pg}=await import("pg"); pool=new pg.Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});
 await pool.query("CREATE TABLE IF NOT EXISTS inbox_messages(id TEXT PRIMARY KEY,data JSONB NOT NULL,ts BIGINT NOT NULL)");
 await pool.query("CREATE TABLE IF NOT EXISTS inbox_contacts(wa_id TEXT PRIMARY KEY,data JSONB NOT NULL)");
 await pool.query("CREATE TABLE IF NOT EXISTS inbox_reads(wa_id TEXT PRIMARY KEY,seen_until BIGINT NOT NULL)");
 const r=await pool.query("SELECT data FROM inbox_messages ORDER BY ts"); db.messages=r.rows.map(x=>x.data);
 const rc=await pool.query("SELECT data FROM inbox_contacts"); db.contacts=rc.rows.map(x=>x.data);
 const rr=await pool.query("SELECT wa_id,seen_until FROM inbox_reads");
 db.reads=Object.fromEntries(rr.rows.map(x=>[x.wa_id,Number(x.seen_until)]));
 console.log("[inbox] Postgres ligado,",db.messages.length,"mensagens,",db.contacts.length,"contatos"); }
db.contacts ??= [];
db.reads ??= {};
db.internal_media ??= {};
const INTERNAL_ID="equipe"; // conversa interna fixada Diego+Gustavo+Rock; NUNCA vai para cliente/Meta
async function storeInternalMedia(id,mime,filename,buffer){
  if(pool){ await pool.query("CREATE TABLE IF NOT EXISTS inbox_internal_media(id TEXT PRIMARY KEY,mime TEXT NOT NULL,filename TEXT,data BYTEA NOT NULL)");
    await pool.query("INSERT INTO inbox_internal_media(id,mime,filename,data) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET mime=EXCLUDED.mime,filename=EXCLUDED.filename,data=EXCLUDED.data",[id,mime,filename,buffer]); }
  else { db.internal_media[id]={mime,filename,base64:buffer.toString("base64")}; save(); }
}
async function getInternalMedia(id){
  if(pool){ await pool.query("CREATE TABLE IF NOT EXISTS inbox_internal_media(id TEXT PRIMARY KEY,mime TEXT NOT NULL,filename TEXT,data BYTEA NOT NULL)");
    const r=await pool.query("SELECT mime,filename,data FROM inbox_internal_media WHERE id=$1",[id]);
    return r.rows[0]?{mime:r.rows[0].mime,filename:r.rows[0].filename,buffer:r.rows[0].data}:null; }
  const m=db.internal_media[id]; return m?{mime:m.mime,filename:m.filename,buffer:Buffer.from(m.base64,"base64")}:null;
}
function storeMessage(m){ if(db.messages.some(x=>x.id===m.id)) return false; db.messages.push(m); save(); if(pool) pool.query("INSERT INTO inbox_messages(id,data,ts) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",[m.id,JSON.stringify(m),m.ts]).catch(e=>console.error("[inbox] pg",e.message)); return true; }
function updateMessage(m){ save(); if(pool) pool.query("UPDATE inbox_messages SET data=$2 WHERE id=$1",[m.id,JSON.stringify(m)]).catch(e=>console.error("[inbox] pg update",e.message)); }
function storeContact(c){ const i=db.contacts.findIndex(x=>x.wa_id===c.wa_id); if(i>=0) db.contacts[i]={...db.contacts[i],...c}; else db.contacts.push(c); save();
 if(pool) pool.query("INSERT INTO inbox_contacts(wa_id,data) VALUES($1,$2) ON CONFLICT(wa_id) DO UPDATE SET data=EXCLUDED.data",[c.wa_id,JSON.stringify(db.contacts.find(x=>x.wa_id===c.wa_id))]).catch(e=>console.error("[inbox] pg contato",e.message)); }
// Lidas sincronizadas: abrir a conversa em qualquer aparelho marca no
// servidor (seen_until por conversa) e todos os aparelhos veem o mesmo
// estado no próximo /api/conversations. Só avança, nunca volta.
function storeRead(wa_id,ts){
 const lastTs=db.messages.filter(m=>m.wa_id===wa_id).reduce((a,m)=>Math.max(a,m.ts||0),0);
 const seen=Math.min(Number(ts)||lastTs,lastTs);
 if(!seen||seen<=(db.reads[wa_id]||0)) return db.reads[wa_id]||0;
 db.reads[wa_id]=seen; save();
 if(pool) pool.query("INSERT INTO inbox_reads(wa_id,seen_until) VALUES($1,$2) ON CONFLICT(wa_id) DO UPDATE SET seen_until=GREATEST(inbox_reads.seen_until,EXCLUDED.seen_until)",[wa_id,seen]).catch(e=>console.error("[inbox] pg lida",e.message));
 return seen;
}
// Recado novo para o Gustavo: leitura separada da leitura geral da caixa.
// Diego/Rock abrindo a conversa NÃO limpa; só limpa quando o Gustavo abre
// (autor Gustavo na caixa) ou posta algo na conversa. Sem registro ainda,
// vale o corte da limpeza de 29/12: os recados da viagem já entram não lidos.
const GUSTAVO_READ_KEY="equipe_gustavo_lido";
function gustavoSeenUntil(){ return db.reads[GUSTAVO_READ_KEY] ?? INTERNAL_CLEANUP_CUTOFF; }
function storeGustavoRead(ts){
 const lastTs=db.messages.filter(m=>m.wa_id===INTERNAL_ID).reduce((a,m)=>Math.max(a,m.ts||0),0);
 const seen=Math.min(Number(ts)||lastTs,lastTs);
 if(!seen||seen<=gustavoSeenUntil()) return gustavoSeenUntil();
 db.reads[GUSTAVO_READ_KEY]=seen; save();
 if(pool) pool.query("INSERT INTO inbox_reads(wa_id,seen_until) VALUES($1,$2) ON CONFLICT(wa_id) DO UPDATE SET seen_until=GREATEST(inbox_reads.seen_until,EXCLUDED.seen_until)",[GUSTAVO_READ_KEY,seen]).catch(e=>console.error("[inbox] pg lido gustavo",e.message));
 return seen;
}
const INTERNAL_CLEANUP_CUTOFF=Date.parse("2026-12-29T19:04:00-03:00"); db.messages=db.messages.filter(m=>m.wa_id!==INTERNAL_ID||m.ts>=INTERNAL_CLEANUP_CUTOFF||(m.type==="image"&&m.text==="📷 Foto")); save(); if(pool)pool.query("DELETE FROM inbox_messages WHERE data->>'wa_id'=$1 AND ts<$2 AND NOT (data->>'type'='image' AND data->>'text'='📷 Foto')",[INTERNAL_ID,INTERNAL_CLEANUP_CUTOFF]).catch(e=>console.error("[db] limpeza interna",e.message)); if(!db.messages.some(m=>m.wa_id===INTERNAL_ID))
  storeMessage({id:"internal-welcome",wa_id:INTERNAL_ID,name:"Gustavo",direction:"internal",type:"text",
    text:"Conversa interna com o Gustavo (Diego, Gustavo e Rock). Mensagens e fotos daqui NÃO vão para o cliente. Se um cliente pedir uma foto específica, o Rock avisa aqui, o Gustavo joga a foto aqui e o Rock manda para o cliente.",
    ts:Date.now(),status:"internal",author:"Rock"});
function normalizePhone(raw){ let d=String(raw||"").replace(/\D/g,""); if(d.startsWith("0")) d=d.slice(1);
 if(d.length===10||d.length===11) d="55"+d; return /^55\d{10,11}$/.test(d)?d:null; }

// --- Transcrição automática de áudio ---
// Sem chave no chat: Diego cola a chave gratuita (Groq) direto no Render em
// TRANSCRIBE_API_KEY. Opcional: TRANSCRIBE_BASE_URL / TRANSCRIBE_MODEL
// (qualquer API compatível com OpenAI /audio/transcriptions).
const TRANSCRIBE_API_KEY=process.env.TRANSCRIBE_API_KEY||"";
const TRANSCRIBE_BASE_URL=(process.env.TRANSCRIBE_BASE_URL||"https://api.groq.com/openai/v1").replace(/\/$/,"");
const TRANSCRIBE_MODEL=process.env.TRANSCRIBE_MODEL||"whisper-large-v3-turbo";
async function fetchMedia(mediaId){ const meta=await fetch(`${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${mediaId}`,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}});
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


// --- Áudio gravado no navegador -> formato aceito pela Meta ---
// O Chrome grava em WebM/Opus, que a Cloud API do WhatsApp RECUSA
// (aceita OGG/Opus, MP3, MP4/AAC, AMR). WebM e OGG carregam os mesmos
// pacotes Opus, então convertemos só o "envelope" (remux), sem
// re-codificar, sem ffmpeg e sem custo. Safari grava MP4 e Firefox OGG,
// que já são aceitos e passam direto.
function readVint(buf, pos, keepMarker) {
  if (pos >= buf.length) throw new Error("webm truncado");
  const first = buf[pos];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8 || pos + len > buf.length) throw new Error("webm inválido");
  let value = keepMarker ? first : (first & (mask - 1));
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i];
  return { value, len };
}
function readElement(buf, pos, end) {
  const id = readVint(buf, pos, true);
  const size = readVint(buf, pos + id.len, false);
  const dataStart = pos + id.len + size.len;
  const unknown = size.value === Math.pow(2, 7 * size.len) - 1;
  const dataEnd = unknown ? end : Math.min(end, dataStart + size.value);
  return { id: id.value, start: dataStart, end: dataEnd, next: dataEnd };
}
function readUint(buf, start, end) {
  let v = 0; for (let i = start; i < end; i++) v = v * 256 + buf[i]; return v;
}
function opusDurationSamples(packet) {
  if (!packet.length) return 960;
  const toc = packet[0], config = toc >> 3, code = toc & 3;
  const frameMs = [10,20,40,60,10,20,40,60,10,20,40,60,10,20,10,20,
                   2.5,5,10,20,2.5,5,10,20,2.5,5,10,20,2.5,5,10,20][config] || 20;
  let frames = 1;
  if (code === 1 || code === 2) frames = 2;
  else if (code === 3 && packet.length > 1) frames = packet[1] & 0x3f;
  return Math.round(frameMs * 48) * Math.max(1, frames);
}
const OGG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();
function oggPage(packets, granule, serial, seq, headerType) {
  const segments = [];
  for (const pkt of packets) {
    let n = pkt.length;
    while (n >= 255) { segments.push(255); n -= 255; }
    segments.push(n);
  }
  const bodyLen = packets.reduce((a, p) => a + p.length, 0);
  const page = Buffer.alloc(27 + segments.length + bodyLen);
  page.write("OggS", 0, "ascii");
  page[5] = headerType;
  page.writeBigInt64LE(BigInt(granule), 6);
  page.writeUInt32LE(serial, 14);
  page.writeUInt32LE(seq, 18);
  page[26] = segments.length;
  segments.forEach((v, i) => page[27 + i] = v);
  let off = 27 + segments.length;
  for (const pkt of packets) { pkt.copy(page, off); off += pkt.length; }
  let crc = 0;
  for (let i = 0; i < page.length; i++)
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  page.writeUInt32LE(crc, 22);
  return page;
}
export function webmOpusToOgg(buf) {
  let codecPrivate = null, channels = 1, timestampScale = 1000000;
  const packets = []; // {data, timeMs}
  function parseBlock(start, end, clusterTs) {
    const track = readVint(buf, start, false);
    let pos = start + track.len;
    const timecode = buf.readInt16BE(pos); pos += 2;
    const flags = buf[pos]; pos += 1;
    const lacing = (flags >> 1) & 3;
    const timeMs = (clusterTs + timecode) * timestampScale / 1e6;
    const frames = [];
    if (lacing === 0) {
      frames.push(buf.subarray(pos, end));
    } else {
      const count = buf[pos] + 1; pos += 1;
      const sizes = [];
      if (lacing === 1) { // Xiph
        for (let i = 0; i < count - 1; i++) {
          let sz = 0; while (buf[pos] === 255) { sz += 255; pos++; }
          sz += buf[pos]; pos++; sizes.push(sz);
        }
      } else if (lacing === 2) { // fixed
        const sz = Math.floor((end - pos) / count);
        for (let i = 0; i < count - 1; i++) sizes.push(sz);
      } else { // EBML
        let first = readVint(buf, pos, false); pos += first.len;
        sizes.push(first.value);
        let prev = first.value;
        for (let i = 1; i < count - 1; i++) {
          const v = readVint(buf, pos, false); pos += v.len;
          const bias = Math.pow(2, 7 * v.len - 1) - 1;
          prev = prev + (v.value - bias); sizes.push(prev);
        }
      }
      let off = pos;
      for (const sz of sizes) { frames.push(buf.subarray(off, off + sz)); off += sz; }
      frames.push(buf.subarray(off, end));
    }
    let t = timeMs;
    for (const f of frames) {
      if (f.length) packets.push({ data: Buffer.from(f), timeMs: t });
      t += opusDurationSamples(f) / 48;
    }
  }
  function walk(start, end, clusterTs) {
    let pos = start;
    while (pos < end) {
      let el;
      try { el = readElement(buf, pos, end); } catch { break; }
      if (el.next <= pos) break;
      switch (el.id) {
        case 0x1a45dfa3: case 0x18538067: case 0x1549a966: // EBML, Segment, Info
        case 0x1654ae6b: case 0xae: case 0xe1:           // Tracks, TrackEntry, Audio
          walk(el.start, el.end, clusterTs); break;
        case 0x2ad7b1: timestampScale = readUint(buf, el.start, el.end) || 1000000; break;
        case 0x63a2: codecPrivate = Buffer.from(buf.subarray(el.start, el.end)); break;
        case 0x9f: channels = readUint(buf, el.start, el.end) || 1; break;
        case 0x1f43b675: { // Cluster: primeiro acha o Timestamp, depois os blocos
          let ts = 0, q = el.start;
          while (q < el.end) {
            let e2; try { e2 = readElement(buf, q, el.end); } catch { break; }
            if (e2.id === 0xe7) { ts = readUint(buf, e2.start, e2.end); break; }
            if (e2.next <= q) break; q = e2.next;
          }
          walk(el.start, el.end, ts); break;
        }
        case 0xa3: parseBlock(el.start, el.end, clusterTs); break; // SimpleBlock
        case 0xa0: walk(el.start, el.end, clusterTs); break;       // BlockGroup
        case 0xa1: parseBlock(el.start, el.end, clusterTs); break; // Block
      }
      pos = el.next;
    }
  }
  walk(0, buf.length, 0);
  if (!packets.length) throw new Error("nenhum áudio Opus encontrado no WebM");
  packets.sort((a, b) => a.timeMs - b.timeMs);
  let opusHead = codecPrivate;
  if (!opusHead || opusHead.subarray(0, 8).toString("ascii") !== "OpusHead") {
    opusHead = Buffer.alloc(19);
    opusHead.write("OpusHead", 0, "ascii");
    opusHead[8] = 1; opusHead[9] = channels;
    opusHead.writeUInt16LE(312, 10);        // pre-skip
    opusHead.writeUInt32LE(48000, 12);
  }
  const preSkip = opusHead.length >= 12 ? opusHead.readUInt16LE(10) : 312;
  const vendor = Buffer.from("Mercado Musical", "utf8");
  const opusTags = Buffer.concat([
    Buffer.from("OpusTags", "ascii"),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(vendor.length); return b; })(),
    vendor, Buffer.alloc(4),
  ]);
  const serial = 0x4d4d5741; // "MMWA"
  const pages = [oggPage([opusHead], 0, serial, 0, 2),
                 oggPage([opusTags], 0, serial, 1, 0)];
  let seq = 2, batch = [], batchGranule = 0;
  const baseMs = packets[0].timeMs;
  packets.forEach((pkt, i) => {
    batch.push(pkt.data);
    batchGranule = preSkip + Math.round((pkt.timeMs - baseMs) * 48) + opusDurationSamples(pkt.data);
    const last = i === packets.length - 1;
    if (batch.length >= 20 || last) {
      pages.push(oggPage(batch, batchGranule, serial, seq++, last ? 4 : 0));
      batch = [];
    }
  });
  return Buffer.concat(pages);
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
        const contact=(value.contacts||[]).find(c=>c.wa_id===message.from);
        const stored={id:message.id, wa_id:message.from, name:contact?.profile?.name||"", direction:"in", type:message.type, text:message.text?.body||message.image?.caption||message.video?.caption||message.document?.caption||`[${message.type}]`,media_id:message[message.type]?.id||"",mime:message[message.type]?.mime_type||"", ts:Number(message.timestamp)*1000||Date.now(), status:"received"};
        if(contact?.profile?.name) storeContact({wa_id:message.from,name:contact.profile.name});
        // Rock automático: só mensagem nova (retry da Meta não duplica resposta).
        // Áudio NÃO é transcrito: o Rock pede por escrito, como Diego decidiu.
        if(storeMessage(stored)) scheduleRockAuto(message.from);
      }

      for (const status of value.statuses ?? []) {
        console.log("[status] mensagem", status.id, "->", status.status, "| para:", status.recipient_id,
          status.errors ? "| erros: " + JSON.stringify(status.errors).slice(0, 300) : "");
        const m = db.messages.find(x => x.id === status.id);
        if (!m) continue;
        // status só avança (sent -> delivered -> read): webhook fora de ordem
        // não pode rebaixar ✓✓ pra ✓ na lista/bolha. "failed" só vale se a
        // mensagem ainda não foi entregue/lida.
        const rank = { sent: 1, delivered: 2, read: 3 };
        const cur = rank[m.status] || 0, next = rank[status.status] || 0;
        if (next > cur || (status.status === "failed" && cur < 2)) {
          m.status = status.status;
          if (status.errors?.length) m.status_errors = status.errors;
          updateMessage(m);
        }
      }
    }
  }
});


// ---------------------------------------------------------------------------
// Enviar mensagem de texto — Graph API
// POST ${GRAPH_BASE_URL}/v22.0/2275498019214888/messages
// Dentro da janela de 24h após a mensagem do cliente: texto livre.
// Fora da janela: só template aprovado (usar sendTemplate, abaixo).
// ---------------------------------------------------------------------------
export async function sendText(to, text) {
  const url = `${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`;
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
  const url = `${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`;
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

// ---------------------------------------------------------------------------
// Rock automático — SDR por regras no webhook (sem custo, sem chave nova).
// Cliente chamou -> espera a rajada acabar -> decideRock() -> envia pela API
// como Rock e guarda na caixa. Humano/foto/representante/Pix/negociação:
// NÃO responde sozinho; pausa o automático na conversa e avisa na Equipe
// (Diego/Gustavo/Rock). Diego ou Gustavo respondendo na mão pausa o Rock
// naquela conversa por 12h, pra nunca falar por cima deles.
// ---------------------------------------------------------------------------
const rockTimers = new Map();
const REASON_LABEL = {
  humano: "pediu atendimento humano", foto: "mandou foto (olhar antes de responder)",
  midia: "mandou mídia para olhar", representante: "parece representante/fornecedor",
  pagamento_negociacao: "Pix/pagamento/negociação", manutencao: "manutenção sem resposta pronta",
  seguranca: "mensagem de segurança/código (não ler nem repetir)",
  pos_qualificacao: "já qualificou e voltou a perguntar", lead_qualificado: "lead qualificado pelo Rock — conferir estoque/modelos",
  visita_confirmada: "confirmou que vem à loja", ligacao: "pediu ligação",
  envio_falhou: "resposta do Rock falhou no envio", caso_diego: "nova mensagem em caso já com o Diego",
};
function contactOf(wa_id) {
  let c = db.contacts.find((x) => x.wa_id === wa_id);
  if (!c) { c = { wa_id, name: "", created_ts: Date.now() }; db.contacts.push(c); }
  return c;
}
function alertEquipe(wa_id, reason, excerpt, sensitive) {
  const c = contactOf(wa_id);
  const name = c.name || db.messages.find((m) => m.wa_id === wa_id && m.name)?.name || "Cliente";
  const label = REASON_LABEL[reason] || reason;
  const text = `${reason === "lead_qualificado" ? "📌" : "⚠️"} Rock automático: ${name} (final ${String(wa_id).slice(-4)}) — ${label}. Abrir a conversa dele na caixa.${excerpt && !sensitive ? `\n“${String(excerpt).slice(0, 180)}”` : ""}`;
  storeMessage({ id: `alert-${reason}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    wa_id: INTERNAL_ID, name: "Gustavo", direction: "internal", type: "text", text,
    ts: Date.now(), status: "internal", author: "Rock" });
  // Aviso externo opcional (sem custo): se um dia Diego configurar uma URL,
  // o aviso também sai da caixa. Sem URL configurada, nada é enviado.
  if (process.env.ROCK_ALERT_WEBHOOK_URL) {
    fetch(process.env.ROCK_ALERT_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason, name, wa_id, text }) }).catch((e) => console.error("[rock] alerta externo", e.message));
  }
  console.log("[rock] aviso Equipe:", reason, wa_id);
}
async function markReadTyping(messageId) {
  try {
    await fetch(`${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: messageId,
        typing_indicator: { type: "text" } }),
    });
  } catch (e) { console.error("[rock] lido/digitando", e.message); }
}
function noteManual(wa_id, author) {
  // Diego/Gustavo assumiu na mão: Rock automático pausa 12h nesta conversa
  // e a marca "Precisa do Diego" sai (texto e mídia passam por aqui).
  if (["Diego", "Gustavo"].includes(author)) {
    const c = db.contacts.find((x) => x.wa_id === wa_id);
    storeContact({ wa_id, human_until: Date.now() + 12 * 60 * 60 * 1000, needs_diego: false, needs_reason: "", needs_since: 0, needs_cleared_media_id: c?.needs_media_id || c?.needs_cleared_media_id || "", needs_cleared_until: Date.now(), needs_media_id: "" });
  }
}
// Mídia que o Diego precisa olhar na caixa (foto de usado, vídeo, arquivo).
// Áudio/sticker não marcam. A marca é só na caixa: nada de foto no chat
// principal e nenhuma resposta automática ao cliente por causa disso.
const NEEDS_MEDIA_TYPES = new Set(["image", "video", "document"]);
function mediaNeedsReason(type) { return type === "image" ? "foto" : "midia"; }
function scheduleRockAuto(wa_id) {
  if ((!ROCK_AUTO_ENABLED && !ROCK_WELCOME_ONLY) || wa_id === INTERNAL_ID) return;
  clearTimeout(rockTimers.get(wa_id));
  rockTimers.set(wa_id, setTimeout(() => {
    rockTimers.delete(wa_id);
    processRockAuto(wa_id).catch((e) => console.error("[rock]", wa_id, e.message));
  }, ROCK_AUTO_DELAY_MS));
}
async function processRockAuto(wa_id) {
  const now = new Date();
  const c = contactOf(wa_id);
  const state = c.rock_state || {};
  const msgs = db.messages.filter((m) => m.wa_id === wa_id).sort((a, b) => a.ts - b.ts);
  // Conversa antiga (antes do Rock automático): só processa o que chegou
  // depois da última resposta da loja, nunca o histórico já respondido.
  const lastOutTs = msgs.filter((m) => m.direction === "out").at(-1)?.ts || 0;
  const cutoff = Math.max(state.last_processed_ts || 0, state.last_processed_ts ? 0 : lastOutTs);
  let burst = msgs.filter((m) => m.direction === "in" && m.ts > cutoff);
  // Correção de regra: cliente que perguntou compra de instrumento e só
  // recebeu boas-vindas (sem /2) é reprocessado no deploy.
  if (!ROCK_WELCOME_ONLY && !burst.length && state.stage !== "usado_aguardando_foto") {
    const lastIn = msgs.filter((m) => m.direction === "in").at(-1);
    const lastOut = msgs.filter((m) => m.direction === "out").at(-1);
    if (lastIn && lastOut && !lastOut.text?.includes("Quer negociar seu instrumento")
        && /\b(compra|compram|pega|pegam|aceita|aceitam)\b.{0,30}\b(instrumento|usado)/.test((lastIn.text||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,""))
        && now.getTime() - lastIn.ts < 24 * 60 * 60 * 1000) burst = [lastIn];
  }
  if (!burst.length) return;
  const last = burst.at(-1);
  // Foto/vídeo/documento nesta rajada marca "Precisa do Diego" na caixa,
  // mesmo em welcome-only e mesmo se o fluxo abaixo tentaria limpar.
  const mediaMsg = [...burst].reverse().find((m) => NEEDS_MEDIA_TYPES.has(m.type) && m.ts > (c.needs_cleared_until||0) && m.id !== c.needs_cleared_media_id);
  const mediaReason = mediaMsg ? mediaNeedsReason(mediaMsg.type) : "";
  const alreadyMarkedForThisMedia = !!(mediaMsg && c.needs_diego && c.needs_media_id === mediaMsg.id);
  const finish = (newState, needs, reason) => {
    newState.last_processed_ts = last.ts;
    const finalNeeds = !!needs || !!mediaMsg;
    const finalReason = needs && reason && reason !== "caso_diego" ? reason : (mediaReason || reason || "");
    storeContact({ wa_id, rock_state: newState, needs_diego: finalNeeds,
      needs_reason: finalNeeds ? finalReason : "",
      needs_since: finalNeeds ? (alreadyMarkedForThisMedia && c.needs_since ? c.needs_since : Date.now()) : 0,
      needs_media_id: mediaMsg ? mediaMsg.id : (finalNeeds ? (c.needs_media_id || "") : "") });
  };
  // aviso pro Gustavo uma vez por mídia nova (não repete a cada rajada).
  const alertMediaOnce = (newState) => {
    if (!mediaMsg || alreadyMarkedForThisMedia) return;
    alertEquipe(wa_id, mediaReason, mediaMsg.text && !/^\[(image|video|document)\]$/.test(mediaMsg.text) ? mediaMsg.text : `[${mediaMsg.type}]`);
    newState.last_alert_at = now.getTime();
  };
  // Caso já com o Diego (humano/foto/representante...) ou Diego/Gustavo
  // atendendo na mão: Rock não responde por cima, só avisa se for novo.
  const manualOut = msgs.filter((m) => m.direction === "out" && ["Diego", "Gustavo"].includes(m.author)).at(-1);
  const humanActive = (c.human_until || 0) > now.getTime()
    || (manualOut && now.getTime() - manualOut.ts < 12 * 60 * 60 * 1000);
  if ((state.paused_until || 0) > now.getTime() || humanActive) {
    if (mediaMsg) alertMediaOnce(state);
    else if (now.getTime() - (state.last_alert_at || 0) > 30 * 60 * 1000) {
      alertEquipe(wa_id, "caso_diego", last.type === "text" ? last.text : `[${last.type}]`);
      state.last_alert_at = now.getTime();
    }
    finish(state, true, state.escalated_reason || "caso_diego");
    return;
  }
  const prior = msgs.filter((m) => m.ts < burst[0].ts);
  const isFirst = prior.length === 0;
  const returning = !isFirst && burst[0].ts - prior.at(-1).ts > 7 * 24 * 60 * 60 * 1000;
  if (returning) { state.answers = {}; state.stage = undefined; state.completed_at = undefined; state.welcomed = false; }
  if (ROCK_WELCOME_ONLY) {
    // Só boas-vindas: mídia marca na caixa + avisa Equipe, sem responder.
    if (!isFirst && !returning) { alertMediaOnce(state); finish(state, false, ""); return; }
    await markReadTyping(last.id);
    const text = welcomeText(now);
    const data = await sendText(wa_id, text);
    const ok = data && !data.error;
    storeMessage({ id: data?.messages?.[0]?.id || ("rock-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex")),
      wa_id, name: "", direction: "out", type: "text", text, ts: Date.now(),
      status: ok ? "sent" : "failed", author: "Rock", auto: true });
    state.welcomed = ok;
    alertMediaOnce(state);
    finish(state, !ok, ok ? "" : "envio_falhou");
    return;
  }
  await markReadTyping(last.id);
  const decision = decideRock({ messages: burst, state, now, isFirst, returning });
  const newState = decision.state || state;
  if (decision.action === "escalate") {
    newState.paused_until = now.getTime() + 12 * 60 * 60 * 1000;
    newState.last_alert_at = now.getTime();
    alertEquipe(wa_id, decision.reason, last.type === "text" ? last.text : `[${last.type}]`, decision.sensitive);
    finish(newState, true, decision.reason);
    return;
  }
  if (decision.action !== "reply" || !decision.texts?.length) { alertMediaOnce(newState); finish(newState, false, ""); return; }
  for (const text of decision.texts) {
    const data = await sendText(wa_id, text);
    const ok = data && !data.error;
    storeMessage({ id: data?.messages?.[0]?.id || ("rock-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex")),
      wa_id, name: "", direction: "out", type: "text", text, ts: Date.now(),
      status: ok ? "sent" : "failed", author: "Rock", auto: true });
    if (!ok) {
      newState.paused_until = now.getTime() + 12 * 60 * 60 * 1000;
      alertEquipe(wa_id, "envio_falhou", text);
      finish(newState, true, "envio_falhou");
      return;
    }
  }
  if (decision.alert) {
    newState.last_alert_at = now.getTime();
    alertEquipe(wa_id, decision.reason, last.type === "text" ? last.text : `[${last.type}]`);
    finish(newState, decision.reason === "lead_qualificado", decision.reason);
  } else { alertMediaOnce(newState); finish(newState, false, ""); }
  console.log("[rock] respondeu", wa_id, decision.reason || decision.state?.stage || "");
}

// Saúde do servidor (para conferir que está no ar antes de cadastrar na Meta)
app.get("/health", (_req, res) => res.json({ ok: true, phone_number_id: PHONE_NUMBER_ID, rock_auto: ROCK_AUTO_ENABLED, rock_welcome_only: ROCK_WELCOME_ONLY }));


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
  const by={[INTERNAL_ID]:{wa_id:INTERNAL_ID,name:"📌 Gustavo",internal:true,pinned:true,messages:[],created_ts:0}};
  for(const c of db.contacts) by[c.wa_id]={wa_id:c.wa_id,name:c.name||"",messages:[],created_ts:c.created_ts||0,needs_diego:!!c.needs_diego,needs_reason:c.needs_reason||"",needs_since:c.needs_since||0};
  for(const m of db.messages){ (by[m.wa_id]??={wa_id:m.wa_id,name:m.name,messages:[]}).messages.push(m); if(m.name&&!by[m.wa_id].name) by[m.wa_id].name=m.name; }
  const list=Object.values(by).map(c=>({...c,seen_until:db.reads[c.wa_id]||0,gustavo_unread:c.internal?c.messages.filter(m=>m.direction==="internal"&&m.author!=="Gustavo"&&m.ts>gustavoSeenUntil()).length:0,last:c.messages.at(-1)||null})).sort((a,b)=>(b.pinned?1:0)-(a.pinned?1:0)||(b.needs_diego?1:0)-(a.needs_diego?1:0)||(b.last?.ts||b.created_ts||0)-(a.last?.ts||a.created_ts||0));
  res.json(list);
});
app.post("/api/read",(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  const wa_id=req.body?.wa_id===INTERNAL_ID?INTERNAL_ID:normalizePhone(req.body?.wa_id);
  if(!wa_id) return res.status(400).json({error:"wa_id inválido"});
  if(wa_id===INTERNAL_ID&&req.body?.gustavo===true) return res.json({wa_id,gustavo_seen_until:storeGustavoRead(req.body?.ts)});
  res.json({wa_id,seen_until:storeRead(wa_id,req.body?.ts)});
});
// Limpar "Precisa do Diego" sem responder (botão "Já vi" na caixa).
app.post("/api/needs-diego/clear",(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  const wa_id=normalizePhone(req.body?.wa_id);
  if(!wa_id) return res.status(400).json({error:"wa_id inválido"});
  const c=db.contacts.find(x=>x.wa_id===wa_id);
  storeContact({wa_id,needs_diego:false,needs_reason:"",needs_since:0,needs_cleared_media_id:c?.needs_media_id||c?.needs_cleared_media_id||"",needs_cleared_until:Date.now(),needs_media_id:""});
  res.json({wa_id,needs_diego:false});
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
  if(wa_id===INTERNAL_ID){ // interno: só guarda na caixa, sem Meta/cliente
    const m={id:"internal-"+Date.now()+"-"+crypto.randomBytes(4).toString("hex"),wa_id:INTERNAL_ID,name:"Gustavo",direction:"internal",type:"text",text:String(text).slice(0,4000),ts:Date.now(),status:"internal",author:["Rock","Diego","Gustavo"].includes(author)?author:"Rock"};
    storeMessage(m); if(m.author==="Gustavo") storeGustavoRead(m.ts); return res.json(m); }
  const data=await sendText(wa_id,text);
  if(!data||data.error){ const code=data?.error?.code;
    const foraJanela=[131047,131051,470].includes(code);
    return res.status(502).json({error:foraJanela
      ?"Fora da janela de 24h: a Meta só deixa iniciar conversa com template aprovado (e forma de pagamento ativa). Peça pro cliente chamar a loja primeiro ou aprove um template."
      :"A Meta recusou o envio"+(data?.error?.message?": "+data.error.message:"")+(code?` (código ${code})`:""),code}); }
  const m={id:data.messages?.[0]?.id||("local-"+Date.now()),wa_id,name:"",direction:"out",type:"text",text,ts:Date.now(),status:"sent",author:author||"loja"};
  storeMessage(m); noteManual(wa_id,author); res.json(m);
});
app.post("/api/template",async(req,res)=>{
  if(!authed(req)) return res.status(401).json({error:"login"});
  const wa_id=normalizePhone(req.body?.wa_id||req.body?.phone);
  const template=String(req.body?.template||"").trim();
  const params=Array.isArray(req.body?.params)?req.body.params.map(x=>String(x).slice(0,200)):[];
  const author=["Rock","Diego","Gustavo"].includes(req.body?.author)?req.body.author:"Rock";
  if(!wa_id||!template) return res.status(400).json({error:"wa_id e template obrigatórios"});
  const components=params.length?[{type:"body",parameters:params.map(text=>({type:"text",text}))}]:[];
  const data=await sendTemplate(wa_id,template,"pt_BR",components);
  if(!data) return res.status(502).json({error:"A Meta recusou o envio do modelo"});
  const m={id:data.messages?.[0]?.id||("local-"+Date.now()),wa_id,name:String(req.body?.name||"").slice(0,80),direction:"out",type:"template",text:`[modelo ${template}] ${params.join(" · ")}`,ts:Date.now(),status:"sent",author};
  storeContact({wa_id,name:m.name,created_ts:Date.now()}); storeMessage(m); noteManual(wa_id,author); res.json(m);
});
app.get("/api/media/:id",async(req,res)=>{ if(!authed(req)) return res.status(401).end();
 if(req.params.id.startsWith("internal-")){ const m=await getInternalMedia(req.params.id); if(!m) return res.status(404).end();
   res.setHeader("Content-Type",m.mime||"application/octet-stream");
   if(req.query.download) res.setHeader("Content-Disposition",`attachment; filename="${(m.filename||"equipe").replace(/"/g,"")}"`);
   return res.send(m.buffer); }
 const meta=await fetch(`${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${req.params.id}`,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}}); if(!meta.ok) return res.status(502).end();
 const j=await meta.json(); const file=await fetch(j.url,{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}}); if(!file.ok) return res.status(502).end();
 res.setHeader("Content-Type",j.mime_type||"application/octet-stream");
 if(req.query.download){ const ext=(j.mime_type||"").split("/")[1]?.split(";")[0]||"bin"; res.setHeader("Content-Disposition",`attachment; filename="whatsapp-${req.params.id}.${ext}"`); }
 res.send(Buffer.from(await file.arrayBuffer())); });
const MEDIA_TYPES = {
  "image/jpeg": ["image", "jpg"], "image/png": ["image", "png"],
  "audio/ogg": ["audio", "ogg"], "audio/opus": ["audio", "ogg"],
  "audio/mpeg": ["audio", "mp3"], "audio/mp3": ["audio", "mp3"],
  "audio/mp4": ["audio", "m4a"], "audio/x-m4a": ["audio", "m4a"], "audio/m4a": ["audio", "m4a"],
  "audio/aac": ["audio", "aac"], "audio/amr": ["audio", "amr"],
  "video/mp4": ["video", "mp4"], "video/3gpp": ["video", "3gp"],
  "application/pdf": ["document", "pdf"],
};
// O tipo declarado nem sempre é o conteúdo real (Chrome gravando MP4,
// anexo vindo como application/octet-stream): a Meta fareja o arquivo e
// recusa com 131053 se mimetype != conteúdo. Farejamos antes e corrigimos.
export function sniffMime(buf, declared) {
  if (!buf?.length) return declared;
  const ascii = (a, b) => buf.subarray(a, b).toString("ascii");
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3)
    return "audio/webm"; // EBML: gravação do navegador (só áudio aqui)
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(4, 8) === "ftyp") {
    if (declared === "video/mp4" || declared === "audio/mp4") return declared;
    const head = buf.subarray(0, Math.min(buf.length, 65536)).toString("latin1");
    return head.includes("vide") && !head.includes("soun") ? "video/mp4"
      : head.includes("vide") ? "video/mp4" : "audio/mp4";
  }
  if (ascii(0, 3) === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "%PDF") return "application/pdf";
  if (ascii(0, 4) === "#!AM") return "audio/amr";
  return declared;
}
function metaError(detail, fallback) {
  let code = null, msg = "";
  try { const e = JSON.parse(detail).error; code = e?.code; msg = e?.message || ""; } catch {}
  if ([131047, 131051, 470].includes(code))
    return "Fora da janela de 24h: a Meta só deixa iniciar conversa com template aprovado. Peça pro cliente chamar a loja primeiro.";
  return fallback + (msg ? ": " + msg : "") + (code ? ` (código ${code})` : "");
}
app.post("/api/media", express.raw({ type: "*/*", limit: "16mb" }), async (req, res) => {
  if (!authed(req)) return res.status(401).json({ error: "login" });
  const author = req.query.author, caption = req.query.caption || "";
  const internal = req.query.wa_id === INTERNAL_ID;
  const wa_id = internal ? INTERNAL_ID : normalizePhone(req.query.wa_id);
  if (!wa_id) return res.status(400).json({ error: "Escolha uma conversa primeiro." });
  if (!req.body?.length) return res.status(400).json({ error: "Arquivo vazio, tente de novo." });
  let mime = (req.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
  let body = req.body;
  const sniffed = sniffMime(body, mime);
  if (sniffed !== mime) console.log("[mídia] tipo corrigido pelo conteúdo:", mime, "->", sniffed);
  mime = sniffed;
  // Chrome grava WebM/Opus -> vira OGG/Opus, que a Meta aceita
  if (mime === "audio/webm" || mime === "video/webm") {
    try { body = webmOpusToOgg(body); mime = "audio/ogg"; }
    catch (e) {
      console.error("[mídia] conversão webm falhou", e.message);
      return res.status(415).json({ error: "Não consegui converter esse áudio. Tente gravar de novo." });
    }
  }
  if (internal) { // foto/arquivo da equipe: guarda na caixa, sem upload Meta/cliente
    const kind = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "document";
    const filename = String(req.query.name || "arquivo").replace(/[^\w.\- ]+/g, "").slice(0, 80) || "arquivo";
    const mediaId = "internal-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex");
    await storeInternalMedia(mediaId, mime, filename, body);
    const label = { audio: "🎤 Áudio", image: "📷 Foto", video: "🎬 Vídeo", document: "📄 " + filename }[kind];
    const m = { id: mediaId + "-msg", wa_id: INTERNAL_ID, name: "Gustavo", direction: "internal",
                type: kind, text: caption || label, media_id: mediaId, mime, ts: Date.now(),
                status: "internal", author: ["Rock","Diego","Gustavo"].includes(author) ? author : "Rock" };
    storeMessage(m); if(m.author==="Gustavo") storeGustavoRead(m.ts); return res.json(m);
  }
  const known = MEDIA_TYPES[mime];
  if (!known) {
    const dica = mime.startsWith("audio/")
      ? "Esse formato de áudio não é aceito pelo WhatsApp. Envie MP3 ou OGG, ou grave pelo botão do microfone."
      : mime.startsWith("image/")
        ? "Essa imagem não é aceita pelo WhatsApp. Envie JPG ou PNG."
        : "Esse tipo de arquivo não é aceito pelo WhatsApp.";
    return res.status(415).json({ error: dica });
  }
  const [kind, ext] = known;
  if (mime === "audio/opus") mime = "audio/ogg";
  if (mime === "audio/mp3") mime = "audio/mpeg";
  if (mime === "audio/x-m4a" || mime === "audio/m4a") mime = "audio/mp4";
  const rawName = String(req.query.name || (kind === "audio" ? "audio" : "arquivo"))
    .replace(/[^\w.\- ]+/g, "").slice(0, 60) || "arquivo";
  const filename = rawName.toLowerCase().endsWith("." + ext) ? rawName : rawName.replace(/\.[^.]*$/, "") + "." + ext;
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([body], { type: mime }), filename);
  const up = await fetch(`${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/media`,
    { method: "POST", headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, body: form });
  if (!up.ok) {
    const detail = await up.text();
    console.error("[mídia] upload recusado", up.status, detail.slice(0, 500));
    return res.status(502).json({ error: metaError(detail, "A Meta recusou o arquivo") });
  }
  const mediaId = (await up.json()).id;
  const mediaObj = { id: mediaId };
  // voice:true SÓ em OGG/Opus; MP4/MP3 com voice volta 131053 da Meta.
  // Sem OGG, entrega como áudio comum em vez de falhar.
  if (kind === "audio" && req.query.voice === "1" && mime === "audio/ogg") mediaObj.voice = true;
  if (kind !== "audio" && caption) mediaObj.caption = caption;
  if (kind === "document") mediaObj.filename = filename;
  const payload = { messaging_product: "whatsapp", to: wa_id, type: kind, [kind]: mediaObj };
  const sent = await fetch(`${GRAPH_BASE_URL}/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`,
    { method: "POST", headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (!sent.ok) {
    const detail = await sent.text();
    console.error("[mídia] envio recusado", sent.status, detail.slice(0, 500));
    return res.status(502).json({ error: metaError(detail, "A Meta recusou o envio") });
  }
  const data = await sent.json();
  const label = { audio: "🎤 Áudio", image: "📷 Foto", video: "🎬 Vídeo", document: "📄 " + filename }[kind];
  const m = { id: data.messages?.[0]?.id || ("local-" + Date.now()), wa_id, name: "", direction: "out",
              type: kind, text: caption || label, media_id: mediaId, mime, ts: Date.now(),
              status: "sent", author: author || "loja" };
  storeMessage(m); noteManual(wa_id, author); res.json(m);
});
app.get("/",(_req,res)=>res.sendFile(path.join(process.cwd(),"public","index.html")));
app.use(express.static(path.join(process.cwd(),"public")));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
// Ao subir (deploy/restart), retoma cliente que chamou nas últimas 12h e
// ainda não teve resposta da loja — sem responder conversa antiga encerrada.
if (ROCK_AUTO_ENABLED && !ROCK_WELCOME_ONLY) {
  const byWa = {};
  for (const m of db.messages) (byWa[m.wa_id] ??= []).push(m);
  for (const [wa_id, list] of Object.entries(byWa)) {
    if (wa_id === INTERNAL_ID) continue;
    const lastIn = list.filter((m) => m.direction === "in").at(-1);
    const lastOut = list.filter((m) => m.direction === "out").at(-1);
    if (lastIn && Date.now() - lastIn.ts < 24 * 60 * 60 * 1000
        && ((!lastOut || lastIn.ts > lastOut.ts)
            || (/\b(compra|compram|pega|pegam|aceita|aceitam)\b.{0,30}\b(instrumento|usado)/.test((lastIn.text||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,""))
                && !lastOut?.text?.includes("Quer negociar seu instrumento"))))
      scheduleRockAuto(wa_id);
  }
}
// Deploy/restart: mídia recente (48h) que Diego/Gustavo ainda não respondeu
// ganha a marca na caixa, pra foto já pendente não passar batida. Sem aviso
// novo na Equipe e sem mensagem ao cliente; "Já vi"/resposta manual limpa.
{
  const byWa = {};
  for (const m of db.messages) (byWa[m.wa_id] ??= []).push(m);
  for (const [wa_id, list] of Object.entries(byWa)) {
    if (wa_id === INTERNAL_ID) continue;
    const media = [...list].reverse().find((m) => m.direction === "in" && NEEDS_MEDIA_TYPES.has(m.type));
    if (!media || Date.now() - media.ts > 48 * 60 * 60 * 1000) continue;
    const manualAfter = list.some((m) => m.direction === "out" && ["Diego", "Gustavo"].includes(m.author) && m.ts > media.ts);
    const c = contactOf(wa_id);
    const clearedMsg = c.needs_cleared_media_id ? list.find((m) => m.id === c.needs_cleared_media_id) : null;
    if (manualAfter || c.needs_diego || c.needs_cleared_media_id === media.id || media.ts <= (c.needs_cleared_until||0) || (clearedMsg && media.ts <= clearedMsg.ts)) continue;
    storeContact({ wa_id, needs_diego: true, needs_reason: mediaNeedsReason(media.type), needs_since: media.ts, needs_media_id: media.id });
    console.log("[needs-diego] mídia pendente marcada na caixa:", wa_id, media.type);
  }
}
app.listen(Number(PORT), () => {
  console.log(`[webhook] ouvindo na porta ${PORT} — GET /webhook e POST /webhook prontos`);
  console.log(`[webhook] phone_number_id=${PHONE_NUMBER_ID} graph=${GRAPH_API_VERSION}`);
});
