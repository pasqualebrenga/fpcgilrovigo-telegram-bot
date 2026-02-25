// app/api/telegram/route.ts
import crypto from "crypto";

type TgUpdate = any;

function extractText(update: TgUpdate): { chatId?: number; userId?: number; text?: string } {
  const msg = update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post;
  if (!msg) return {};
  const chatId = msg.chat?.id;
  const userId = msg.from?.id;
  const text =
    msg.text ??
    msg.caption ?? // se invii foto con testo
    "";
  return { chatId, userId, text };
}

function isAdmin(userId?: number): boolean {
  if (!userId) return false;
  const raw = process.env.ADMIN_USER_IDS ?? "";
  const allowed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s));
  return allowed.includes(userId);
}

async function tgSendMessage(chatId: number, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN!;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  const payload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };

  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!r.ok) {
    const err = await r.text();
    console.error("Telegram sendMessage failed:", err);
  }
}

function systemPromptRovigo() {
  return `
Sei un redattore sindacale FP CGIL territorio di Rovigo (Polesine).
Compito: riscrivi il testo fornito dall’utente (notizia nazionale/vert. sindacale) in una bozza pronta per canale Telegram locale.

Vincoli editoriali (OBBLIGATORI):
- Non inventare dati, numeri, nomi, date, atti. Se mancano dettagli locali, usa formule prudenti ("sul territorio", "nelle amministrazioni del Polesine") senza fare affermazioni fattuali non verificabili.
- Tono: concreto, diretto, non “AI”, linguaggio sindacale.
- Output massimo ~1100 caratteri (Telegram friendly).
- Struttura fissa:
  1) TITOLO in maiuscolo (1 riga)
  2) 3 bullet (•) con cosa significa per lavoratrici/lavoratori
  3) CHIUSURA territoriale (Rovigo/Polesine) + call to action (contattaci / assemblea / scrivici)

Aggiungi sempre una riga finale: "FP CGIL Rovigo"
`.trim();
}

async function callOpenAI(userText: string): Promise<string> {
  const model = process.env.OPENAI_MODEL ?? "gpt-5.1-mini";
  const apiKey = process.env.OPENAI_API_KEY!;
  const sys = systemPromptRovigo();

  // 1) Provo Responses API (moderna). Se non va, fallback a Chat Completions.
  const responsesUrl = "https://api.openai.com/v1/responses";
  const responsesPayload = {
    model,
    input: [
      { role: "system", content: [{ type: "text", text: sys }] },
      { role: "user", content: [{ type: "text", text: userText }] },
    ],
    max_output_tokens: 450,
  };

  try {
    const r = await fetch(responsesUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(responsesPayload),
    });

    if (r.ok) {
      const data: any = await r.json();
      if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim();

      // parser “robusto”
      const out = (data.output ?? [])
        .flatMap((o: any) => o.content ?? [])
        .filter((c: any) => c.type === "output_text" || c.type === "text")
        .map((c: any) => c.text)
        .filter(Boolean)
        .join("\n")
        .trim();

      if (out) return out;
    } else {
      const t = await r.text();
      console.warn("Responses API not ok, fallback:", t);
    }
  } catch (e) {
    console.warn("Responses API error, fallback:", e);
  }

  // 2) Fallback Chat Completions
  const chatUrl = "https://api.openai.com/v1/chat/completions";
  const chatPayload = {
    model,
    messages: [
      { role: "system", content: sys },
      { role: "user", content: userText },
    ],
    temperature: 0.4,
    max_tokens: 450,
  };

  const r2 = await fetch(chatUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(chatPayload),
  });

  if (!r2.ok) {
    const t2 = await r2.text();
    throw new Error(`OpenAI error: ${t2}`);
  }

  const data2: any = await r2.json();
  const text = data2.choices?.[0]?.message?.content?.trim();
  return text || "Non sono riuscito a generare la bozza. Riprova incollando il testo della notizia.";
}

function verifyTelegramSecret(req: Request) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) return true; // se non lo setti, non blocco (ma meglio settaggio!)
  const got = req.headers.get("x-telegram-bot-api-secret-token");
  return got === expected;
}

export async function POST(req: Request) {
  if (!verifyTelegramSecret(req)) return new Response("Unauthorized", { status: 401 });

  const update: TgUpdate = await req.json();
  const { chatId, userId, text } = extractText(update);

  if (!chatId) return new Response("ok");

  // filtro base: solo admin
  if (!isAdmin(userId)) {
    await tgSendMessage(chatId, "Questo bot è ad uso interno. Se ti serve accesso, scrivimi.");
    return new Response("ok");
  }

  const clean = (text ?? "").trim();

  if (!clean || clean === "/start") {
    await tgSendMessage(
      chatId,
      "Incolla qui una notizia nazionale (testo o link + contesto). Ti preparo una bozza FP CGIL Rovigo pronta da girare."
    );
    return new Response("ok");
  }

  if (clean === "/help") {
    await tgSendMessage(
      chatId,
      "Uso: incolla testo della notizia. Suggerimento: aggiungi 1 riga finale con 'taglio desiderato' (es. enti locali / sanità / ULSS / Comuni)."
    );
    return new Response("ok");
  }

  try {
    const draft = await callOpenAI(clean);
    await tgSendMessage(chatId, draft);
  } catch (e: any) {
    console.error(e);
    await tgSendMessage(chatId, "Errore nel generare la bozza. Riprova tra poco o incolla solo il testo (senza formattazioni strane).");
  }

  return new Response("ok");
}