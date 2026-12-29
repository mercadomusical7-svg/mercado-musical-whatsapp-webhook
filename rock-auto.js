// Rock automático (SDR por regras, sem IA paga e sem chave nova).
// Roda no webhook da Cloud API: cliente chamou -> decide -> servidor envia
// pela API e guarda na caixa. Casos do Diego (humano, foto, representante,
// Pix/negociação) NÃO recebem resposta automática: geram aviso interno.

export const USED_TEXT = `💥 Quer negociar seu instrumento ou equipamento usado? Siga os passos abaixo:
1️⃣ Envie uma foto do produto que deseja vender para verificarmos se trabalhamos com ele.
2️⃣ Caso a resposta seja sim, leve o item até nossa loja junto com:
✅ Documentos pessoais
✅ Comprovante de residência (máximo 3 meses, no seu nome ou de seus pais).
🚨 Importante:
🎸 Só pegamos usados, com valor para revenda!!
🎸 *Só compramos na loja física em Curitiba* !!!
🚨 SOMOS DE *CURITIBA PR*, PARA PRODUTOS DE FORA DA CIDADE, *O ENVIO É DE RESPONSABILIDADE DO VENDEDOR.*
🚨 Não avaliamos por FOTOS
🚨 Não aceitamos:
✅ Instrumentos quebrados ou danificados
✅ Problemas elétricos
✅ Com fortes marcas de uso
🚨 O instrumento deve estar 100%, Revisado e Limpo
Venha nos visitar e faça seu negócio com segurança! 💼 🎶`;

const ADDRESS = "Shopping Boulevard, Loja 2006, BR-116 Linha Verde 16303, Xaxim, Curitiba";
const HOURS = "segunda a sábado das 11h às 21h e domingo das 14h às 18h";

const CATEGORIES = [
  ["violao", /\bviolao\b|\bviola\b/, "violão", "https://www.lojamercadomusical.com.br/cordas/violao/"],
  ["guitarra", /\bguitarra\b/, "guitarra", "https://www.lojamercadomusical.com.br/cordas/guitarra1/"],
  ["baixo", /\bbaixo\b|\bcontrabaixo\b/, "baixo", "https://www.lojamercadomusical.com.br/cordas/baixo1/"],
  ["teclado", /\bteclado\b|\bpiano\b/, "teclado", "https://www.lojamercadomusical.com.br/cordas/teclado/"],
  ["amplificador", /\bamplificador\b|\bcubo\b/, "amplificador", "https://www.lojamercadomusical.com.br/amplificadores/"],
  ["pedal", /\bpedal\b|\bpedaleira\b/, "pedal", "https://www.lojamercadomusical.com.br/cordas/pedais1/"],
  ["audio", /\bfone\b|\bmicrofone\b|\bcaixa de som\b|\bmesa de som\b|\binterface\b/, "áudio", "https://www.lojamercadomusical.com.br/audio/"],
  ["ukulele", /\bukulele\b/, "ukulele", "https://www.lojamercadomusical.com.br/"],
  ["cavaquinho", /\bcavaquinho\b|\bcavaco\b/, "cavaquinho", "https://www.lojamercadomusical.com.br/"],
  ["bateria", /\bbateria\b/, "bateria", "https://www.lojamercadomusical.com.br/"],
  ["acessorio", /\bcordas?\b|\bencordoamento\b|\bcabo\b|\bcapa\b|\bcase\b|\bbag\b|\bsuporte\b|\bpalheta\b|\bafinador\b|\bcorreia\b/, "acessório", "https://www.lojamercadomusical.com.br/"],
];

export function normalizeText(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

function saoPauloParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: get("weekday"),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

export function isStoreOpen(date = new Date()) {
  const { date: day, weekday, minutes } = saoPauloParts(date);
  if (day === "2026-12-31") return minutes >= 11 * 60 && minutes < 16 * 60;
  if (day === "2027-01-01") return false;
  if (weekday === "Sun") return minutes >= 14 * 60 && minutes < 18 * 60;
  return minutes >= 11 * 60 && minutes < 21 * 60;
}

export function welcomeText(date = new Date()) {
  return isStoreOpen(date)
    ? "Oi! 🎸 Seja bem-vindo à Mercado Musical, eu sou o Rock. No que posso te ajudar?"
    : "Oi! 🎸 Seja bem-vindo à Mercado Musical, eu sou o Rock. No momento a loja está fechada, mas deixa sua mensagem por aqui que a gente te responde. Enquanto isso, dá uma olhada nos modelos no site: https://www.lojamercadomusical.com.br";
}

function welcomeIntro(date) {
  return isStoreOpen(date)
    ? "Oi! 🎸 Seja bem-vindo à Mercado Musical, eu sou o Rock."
    : "Oi! 🎸 Seja bem-vindo à Mercado Musical, eu sou o Rock. No momento a loja está fechada, mas consigo te ajudar por aqui.";
}

function detectCategory(t) {
  for (const [key, re, label, url] of CATEGORIES) if (re.test(t)) return { key, label, url };
  return null;
}

function isGreetingOnly(t) {
  return /^(oi+|ola|opa|e ai|bom dia|boa tarde|boa noite|hey|hello)[!. ]*$/.test(t);
}

const QUESTIONS = {
  instrumento: () => "O que você procura? Guitarra, violão, baixo, teclado ou outra coisa?",
  uso: (s) => `Legal! Esse ${s.categoryLabel || "instrumento"} é pra você mesmo ou pra presentear alguém?`,
  nivel: () => "Você está começando agora ou já toca um pouco?",
  tipo: (s) => s.category === "violao"
    ? "Você prefere violão acústico ou elétrico, pra ligar na caixa?"
    : s.category === "baixo"
      ? "Você prefere baixo elétrico ou acústico?"
      : s.category === "teclado"
        ? "Você procura um teclado mais compacto, pra estudar, ou um maior, tipo piano?"
        : "Você já tem algum estilo ou modelo em mente?",
  estilo: () => "Tem alguma cor ou estilo que você curte mais?",
  orcamento: () => "E quanto você pensa em investir, mais ou menos? Assim eu te mostro opções dentro do seu orçamento.",
  visita: () => "Qual seria o melhor dia pra você passar aqui na loja e testar com calma?",
};
const FLOW = ["instrumento", "uso", "nivel", "tipo", "estilo", "orcamento", "visita"];

function nextStage(state) {
  for (const stage of FLOW) {
    if (stage === "instrumento" && state.category) continue;
    if (stage !== "instrumento" && state.answers?.[stage]) continue;
    if (stage === "tipo" && !["violao", "baixo", "teclado"].includes(state.category)) continue;
    if (stage === "estilo" && ["acessorio", "audio", "pedal"].includes(state.category)) continue;
    return stage;
  }
  return "final";
}

function finalText(state, date) {
  const link = state.categoryUrl || "https://www.lojamercadomusical.com.br/";
  const open = isStoreOpen(date);
  return `Perfeito, obrigado pelas informações! 🎸 Vou dar uma conferida no estoque e separar opções de ${state.categoryLabel || "instrumento"} dentro do que você procura. Enquanto isso, dá uma olhada na categoria completa: ${link}\n\nA gente parcela em até 12x, com uma pequena taxa da máquina. ${open ? `Se quiser, passa aqui pra testar: ${ADDRESS}.` : `A loja abre ${HOURS}; quando abrir, passa aqui pra testar: ${ADDRESS}.`}`;
}

// Decide a resposta automática de uma rajada de mensagens novas do cliente.
// context: { now, isFirst, returning }  state: estado SDR salvo no contato.
export function decideRock({ messages, state = {}, now = new Date(), isFirst = false, returning = false }) {
  const s = { answers: {}, ...structuredClone(state || {}) };
  s.answers = { ...(state?.answers || {}) };
  const types = messages.map((m) => m.type);
  const rawText = messages.map((m) => m.text || m.caption || "").join("\n").trim();
  const t = normalizeText(rawText);
  const reply = (texts, extra = {}) => ({ action: "reply", texts: [].concat(texts), state: s, ...extra });
  const escalate = (reason, extra = {}) => {
    s.escalated_reason = reason; s.escalated_at = now.getTime();
    return { action: "escalate", texts: [], reason, state: s, ...extra };
  };

  // Segurança: código de verificação nunca é lido/repetido nem respondido.
  if (/\b(codigo|senha|token)\b.*\b(verificacao|seguranca|2fa|whatsapp)\b|\b2fa\b/.test(t))
    return escalate("seguranca", { sensitive: true });

  // Foto/vídeo/documento: Diego olha (foto de usado, detalhe, representante).
  if (types.some((x) => ["image", "video", "document", "sticker", "location"].includes(x)))
    return escalate(types.includes("image") ? "foto" : "midia");

  // Áudio: não ouvimos; pede por escrito (com boas-vindas se for a 1ª).
  if (types.includes("audio")) {
    s.stage = s.stage || "instrumento";
    const ask = "Infelizmente não consigo ouvir áudio por aqui. Consegue me mandar por escrito o que você procura?";
    return reply(isFirst || returning ? `${welcomeIntro(now)} ${ask}` : `Oi! 🎸 ${ask}`);
  }
  if (!t) return { action: "none", texts: [], state: s };

  // Pedido de humano / Diego / gerente: para o automático e avisa.
  if (/\b(humano|atendente|pessoa de verdade|falar com (o )?diego|gerente|responsavel|dono da loja)\b/.test(t)) {
    s.escalated_reason = "humano"; s.escalated_at = now.getTime();
    return reply("Só um minuto, vou chamar o Diego para te dar um atendimento humano, só um minuto.", { reason: "humano", alert: true });
  }

  // Ligação: orienta telefone convencional no mesmo número e avisa.
  if (/\b(ligar|ligacao|me liga|posso ligar|telefone)\b/.test(t) && !/\b(numero|endereco)\b/.test(t)) {
    s.escalated_reason = "ligacao"; s.escalated_at = now.getTime();
    return reply("Por aqui a gente conversa por mensagem mesmo 🎸 Se precisar ligar, é no telefone convencional da loja, no mesmo número: (41) 3246-5900. E me conta por aqui o que você procura que eu já te ajudo.", { reason: "ligacao", alert: true });
  }

  // Representante/fornecedor: sem SDR, avisa o Diego.
  if (/\b(representante|fornecedor|distribuidora|atacado|tabela de precos|pedido de reposicao|nota fiscal do pedido)\b/.test(t)
      || /\b(sou|trabalho) (da|na|com a) .{0,30}\b(representacoes|distribuidora|importadora)\b/.test(t))
    return escalate("representante");

  // Venda de usado/troca: ler a mensagem primeiro. Na primeira conversa,
  // boas-vindas do Rock e, na sequência, o texto /2 completo — nunca só
  // boas-vindas, nunca qualificar antes. Quem quer COMPRAR usado/seminovo
  // não entra aqui (segue o SDR normal).
  const buyingUsed = /\b(quero comprar|comprar um|comprar uma|procuro|busco|tenho interesse|voces tem|tem algum|tem alguma|tem disponivel)\b/.test(t)
    && !/\b(vender|vendo|troca|trocar|desapeg)/.test(t);
  const sellingUsed = !buyingUsed && (
    /\b(quero vender|queria vender|vender meu|vender minha|vender uns|vender um|vender uma|vendo meu|vendo minha|vendo uns|vendo um|vendo uma|desapeg\w*|passar pra frente|passar para frente)\b/.test(t)
    || /\b(voces|vcs) (compram|compra|pegam|pega|aceitam|aceita|negociam|negocia)\b/.test(t)
    || /\b(compram|compra|pegam|pega|aceitam|aceita) (usado|usados|troca|instrumento|instrumentos|equipamento|equipamentos)\b/.test(t)
    || /\b(compra|compram) instrumento/.test(t)
    || /\b(aceita|aceitam|faz|fazem) troca\b|\btrocar (meu|minha|um|uma|uns)\b|\btroca (meu|minha)\b|\busado como (parte|entrada)\b|\bcomo parte (do|de) pagamento\b/.test(t)
    || /\b(avaliar|avaliacao|quanto vale|quanto pagam|quanto voces pagam)\b.{0,40}\b(meu|minha|usado|usada|instrumento|guitarra|violao|baixo|teclado)\b/.test(t)
    || /\b(negociar|negociacao) (meu|minha|uns|um|uma|instrumento|equipamento)\b/.test(t)
    // "tenho uns instrumentos usados", "tenho uma guitarra usada aqui":
    // quem tem o usado e chamou a loja quer negociar (compra já excluída).
    || /\btenho\b(?!.{0,20}\binteresse\b).{0,50}\busad[oa]s?\b/.test(t)
    || /\b(instrumentos|equipamentos) usados\b.{0,40}\b(vender|negociar|troca|interesse|pega|compram|aceita)/.test(t)
    || /\btenho .{0,40}(pra|para) vender\b/.test(t)
  );
  if (sellingUsed) {
    const intro = isFirst || returning || !s.welcomed ? `${welcomeIntro(now)} ` : "";
    s.welcomed = true;
    if (/\b(sax|flauta|clarinete|trompete|trombone|violino|violoncelo|bateria|prato|caixa de bateria|tons)\b/.test(t)) {
      s.stage = "usado_recusado";
      return reply(`${intro}Obrigado por chamar! 🎸 Infelizmente a gente não pega instrumento de sopro, percussão ou orquestra. Se tiver guitarra, violão, baixo ou teclado pra negociar, me conta que eu te explico como funciona.`);
    }
    s.stage = "usado_aguardando_foto";
    return reply([`${intro}Ah sim, vou te explicar como funciona 👇`, USED_TEXT], { reason: "usado_2" });
  }
  if (s.stage === "usado_aguardando_foto" && /\b(quanto|valor|preco|paga|oferece)\b/.test(t))
    return reply("A gente não avalia por foto nem passa preço antes de ver o instrumento 🎸 Manda uma foto dele aqui primeiro, por favor, que eu já encaminho pra avaliação da loja.");

  // Pix/pagamento/negociação/desconto: caso do Diego, não responde sozinho.
  if (/\b(desconto|menor preco|preco final|faz por|fecha por|negociar o preco)\b/.test(t))
    return reply("Olha, todos os nossos preços já são de oportunidade para pagamento à vista. Mas temos a possibilidade do parcelamento em até 12x, com uma pequena taxa da máquina. Qual você prefere?");
  if (/\b(pix|chave pix|boleto)\b/.test(t))
    return escalate("pagamento_negociacao");
  if (/\b(parcela|parcelamento|cartao|12x|sem juros)\b/.test(t))
    return reply("A gente parcela em até 12x, com uma pequena taxa da máquina 🎸 Me conta o que você procura que eu te ajudo a escolher.");

  // IA: nunca negar; confirmar vinda à loja revela e avisa quem atende no físico.
  if (/\b(voce e (um )?(robo|ia|inteligencia artificial)|e um robo|atendimento automatico)\b/.test(t))
    return reply("Sou o Rock, o atendente virtual da Mercado Musical 🎸 Consigo te ajudar por aqui e, se precisar, chamo o Diego ou o Gustavo. O que você procura?");
  if (/\b(vou (na|a) loja|vou passar ai|passo ai|vou buscar|irei ai|vou ai)\b/.test(t)) {
    s.escalated_reason = "visita_confirmada"; s.escalated_at = now.getTime();
    return reply(`Legal, te esperamos! 🎸 Só lembrando: eu sou o Rock, uma IA — no atendimento físico lá na loja quem te atende é o Diego ou o Gustavo, tá bom?\n\n📍 ${ADDRESS}\n🕰 ${HOURS[0].toUpperCase() + HOURS.slice(1)}.`, { reason: "visita_confirmada", alert: true });
  }

  // Informações diretas da loja.
  if (/\b(endereco|onde fica|localizacao|como chego)\b/.test(t))
    return reply(`A gente fica no ${ADDRESS} 🎸 Abrimos ${HOURS}.`);
  if (/\b(horario|que horas|abre|fecha|aberto|fechado|funciona hoje)\b/.test(t))
    return reply(isStoreOpen(now)
      ? `Estamos abertos agora 🎸 Nosso horário é ${HOURS}. Ficamos no ${ADDRESS}.`
      : `No momento a loja está fechada, mas consigo te ajudar por aqui 🎸 Nosso horário é ${HOURS}. O que você procura?`);
  if (/\b(curitiba|regiao metropolitana)\b/.test(t) && s.stage === "entrega_cidade") {
    s.stage = nextStage(s);
    return reply("Perfeito! 🎸 A loja não faz entrega própria, mas você pode mandar um motoboy/Uber retirar aqui na loja depois do pagamento confirmado. Quer que eu te explique como pedir?");
  }
  if (/\b(outra cidade|outro estado|fora de curitiba|sao paulo|rio de janeiro|salvador)\b/.test(t) && s.stage === "entrega_cidade") {
    s.stage = nextStage(s);
    return reply("Nesse caso você compra pelo nosso site, que a gente envia para todo o Brasil 🎸 https://www.lojamercadomusical.com.br/ Me conta o que você procura que eu te ajudo a escolher.");
  }
  if (/\b(entrega|entregam|frete|envio|envia|motoboy|uber)\b/.test(t)) {
    s.stage = "entrega_cidade";
    return reply("É pra Curitiba ou região metropolitana, ou pra outra cidade/estado? 🎸");
  }
  if (/\b(garantia)\b/.test(t))
    return reply("Tanto os novos quanto os seminovos têm 3 meses de garantia contra defeitos de fabricação 🎸 Os seminovos saem revisados pela nossa luthieria interna. Você procura algum modelo específico?");
  if (/\b(troca de cordas|setup|regulagem|manutencao|conserto|reparo|luthieria)\b/.test(t)) {
    if (/\b(troca de cordas)\b/.test(t)) return reply("A troca de cordas sai R$ 100 + o jogo de cordas que você escolher, com limpeza e hidratação da escala 🎸 Não fazemos na hora: você deixa o instrumento e retira no dia seguinte. Quer que eu te passe o endereço?");
    if (/\b(setup|regulagem)\b/.test(t)) return reply("O setup/regulagem geral sai R$ 280, com limpeza, hidratação, cordas, ajuste do braço e oitavas 🎸 Com nivelamento de trastes sai R$ 380. O prazo médio é de 10 a 15 dias. Quer trazer pra gente avaliar?");
    return escalate("manutencao");
  }
  if (/^(obrigado|obrigada|valeu|beleza|ok|ta bom|entendi)[!. ]*$/.test(t))
    return reply("Imagina, obrigado você por chamar! 🎸 Se precisar de qualquer coisa, é só mandar por aqui.");
  if (/^(tchau|ate mais|falou)[!. ]*$/.test(t))
    return reply("Até mais! 🎸 Qualquer coisa, chama a gente por aqui.");

  // --- SDR ---
  const cat = detectCategory(t);
  if (cat && cat.key !== s.category) {
    // Troca de instrumento no meio: recomeça a qualificação daquele item.
    if (s.category && s.stage === "final") s.answers = {};
    s.category = cat.key; s.categoryLabel = cat.label; s.categoryUrl = cat.url;
  }
  if (/\b(preco|valor|quanto custa|quanto e|tem em estoque|disponivel|ainda tem)\b/.test(t))
    s.askedPrice = true;

  // Registra a resposta da pergunta que estava aberta.
  if (s.stage && FLOW.includes(s.stage) && s.stage !== "instrumento" && !isGreetingOnly(t))
    s.answers[s.stage] = rawText.slice(0, 200);

  if (isGreetingOnly(t) && (isFirst || returning || !s.welcomed)) {
    s.welcomed = true; s.stage = nextStage(s);
    return reply(welcomeText(now));
  }
  if (isGreetingOnly(t)) return reply("Oi! 🎸 Me conta, o que você procura hoje?");

  const stage = nextStage(s);
  s.stage = stage;
  const intro = (isFirst || returning) && !s.welcomed ? `${welcomeIntro(now)} ` : "";
  s.welcomed = true;
  if (stage === "final") {
    if (s.completed_at && now.getTime() - s.completed_at < 6 * 60 * 60 * 1000 && !cat)
      return escalate("pos_qualificacao");
    s.completed_at = now.getTime();
    return reply(intro + finalText(s, now), { reason: "lead_qualificado", alert: true });
  }
  const ack = s.askedPrice && stage === "orcamento"
    ? "Boa! Pra eu te mostrar as opções certas no seu orçamento, me conta: "
    : intro ? "" : "";
  return reply(intro + ack + QUESTIONS[stage](s));
}
