// Voice for the app: what the business says becomes text, and text becomes speech.
// OpenRouter first when its key is set (one account for everything: Whisper Turbo to listen, a free
// Fish Audio voice then Kokoro to speak), then NagaAI, then Puter on the owner's own allowance.
// All optional: the browser can also do the listening and the speaking on its own.
import { puterSpeech, puterTranscribe } from "./puter.mjs";
import { openrouterKey } from "./openrouter.mjs";

const nagaKey = () => process.env.NAGAAI_API_KEY ?? "";
const nagaBase = () => (process.env.NAGAAI_BASE_URL ?? "https://api.naga.ac/v1").replace(/\/$/, "");
const nagaSttModel = () => process.env.NAGAAI_TRANSCRIBE_MODEL ?? "gpt-4o-transcribe";
const nagaTtsModel = () => process.env.NAGAAI_TTS_MODEL ?? "gpt-4o-mini-tts";
const nagaVoice = () => process.env.NAGAAI_TTS_VOICE ?? "alloy";

const orBase = () => (process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
const list = (v, dflt) => (v || dflt).split(",").map((x) => x.trim()).filter(Boolean);
const orSttModels = () => list(process.env.OPENROUTER_STT_MODELS, "openai/whisper-large-v3-turbo,qwen/qwen3-asr-0.6b");
const orTtsModels = () => list(process.env.OPENROUTER_TTS_MODELS, "fish-audio/s2.1-pro-free:free,hexgrad/kokoro-82m");
// Kokoro voices belong to one language each.
const KOKORO = { es: "ef_dora", en: "af_heart", fr: "ff_siwis", it: "if_sara", pt: "pf_dora", hi: "hf_alpha", ja: "jf_alpha", zh: "zf_xiaobei" };
const FORMATS = { webm: "webm", mp4: "m4a", "x-m4a": "m4a", m4a: "m4a", aac: "aac", ogg: "ogg", mpeg: "mp3", mp3: "mp3", wav: "wav", "x-wav": "wav" };
const LANG_NAMES = { english: "en", spanish: "es", castilian: "es", french: "fr", german: "de", italian: "it", portuguese: "pt", hindi: "hi", catalan: "ca" };
const normLang = (l) => { const s = String(l ?? "").toLowerCase(); return LANG_NAMES[s] ?? (s.length >= 2 ? s.slice(0, 2) : ""); };

async function openrouterTranscribe(buffer, mime, lang) {
  const format = FORMATS[String(mime).split(";")[0].split("/")[1] ?? ""] ?? "webm";
  const data = buffer.toString("base64");
  for (const model of orSttModels()) {
    for (const response_format of ["verbose_json", "json"]) {
      const r = await fetch(`${orBase()}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${openrouterKey()}`, "Content-Type": "application/json", "X-Title": "Polar Marketing" },
        body: JSON.stringify({ model, input_audio: { data, format }, response_format, ...(lang ? { language: String(lang).slice(0, 2).toLowerCase() } : {}) }),
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        const text = String(d?.text ?? "").trim();
        return text ? { text, provider: "openrouter", model, language: normLang(d?.language) } : null;
      }
      const msg = await r.text().catch(() => "");
      console.warn(`[voice] OpenRouter ${model} answered ${r.status}: ${msg.replace(/\s+/g, " ").slice(0, 140)}`);
      // Out of credit or a $0 key limit: no other OpenRouter model will do better.
      if (r.status === 402 || r.status === 403 || r.status === 401) return null;
      if (!(r.status === 400 && response_format === "verbose_json")) break;
    }
  }
  return null;
}

async function openrouterSpeak(text, lang) {
  for (const model of orTtsModels()) {
    const body = { model, input: text, response_format: "mp3" };
    if (model.startsWith("hexgrad/kokoro")) body.voice = KOKORO[lang] ?? KOKORO.en;
    const r = await fetch(`${orBase()}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openrouterKey()}`, "Content-Type": "application/json", "X-Title": "Polar Marketing" },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const buffer = Buffer.from(await r.arrayBuffer());
      if (buffer.length) return { buffer, ext: "mp3", provider: "openrouter", model };
    } else {
      console.warn(`[voice] OpenRouter ${model} could not speak (${r.status})`);
    }
  }
  return null;
}

/** Is any speech-to-text available? */
export const canTranscribe = () => !!(openrouterKey() || nagaKey());

/** Turn a recording into text. OpenRouter first, then NagaAI, then Puter. Returns null when none can. */
export async function transcribe(buffer, mime = "audio/webm", { lang = "" } = {}) {
  if (!buffer?.length) return null;
  if (openrouterKey()) {
    try {
      const heard = await openrouterTranscribe(buffer, mime, lang);
      if (heard) return heard;
    } catch (e) {
      console.warn("[voice] OpenRouter could not transcribe:", e.message);
    }
  }
  if (nagaKey()) {
    try {
      const form = new FormData();
      form.append("file", new Blob([buffer], { type: mime }), "voice");
      form.append("model", nagaSttModel());
      if (lang) form.append("language", String(lang).slice(0, 2).toLowerCase());
      const r = await fetch(`${nagaBase()}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${nagaKey()}` }, body: form });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        const text = String(d?.text ?? "").trim();
        if (text) return { text, provider: "nagaai", model: nagaSttModel() };
      } else {
        console.warn("[voice] NagaAI answered", r.status);
      }
    } catch (e) {
      console.warn("[voice] NagaAI could not transcribe:", e.message);
    }
  }
  try {
    const text = await puterTranscribe(buffer, mime);
    if (text) return { text: String(text).trim(), provider: "puter" };
  } catch (e) {
    console.warn("[voice] Puter could not transcribe:", e.message);
  }
  return null;
}

/** Say a sentence out loud. OpenRouter first, then NagaAI, then Puter. Returns { buffer, ext } or null. */
export async function speak(text, lang = "es", { max = 300 } = {}) {
  const t = String(text ?? "").slice(0, max);
  if (!t) return null;
  if (openrouterKey()) {
    try {
      const out = await openrouterSpeak(t, String(lang).slice(0, 2));
      if (out) return out;
    } catch (e) {
      console.warn("[voice] OpenRouter could not speak:", e.message);
    }
  }
  if (nagaKey()) {
    try {
      const r = await fetch(`${nagaBase()}/audio/speech`, {
        method: "POST",
        headers: { Authorization: `Bearer ${nagaKey()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: nagaTtsModel(), input: t, voice: nagaVoice() }),
      });
      if (r.ok) {
        const buffer = Buffer.from(await r.arrayBuffer());
        if (buffer.length) return { buffer, ext: "mp3", provider: "nagaai" };
      }
    } catch (e) {
      console.warn("[voice] NagaAI could not speak:", e.message);
    }
  }
  try {
    const out = await puterSpeech(t, lang === "en" ? "en" : "es");
    if (out?.buffer?.length) return { buffer: out.buffer, ext: out.ext, provider: "puter" };
  } catch (e) {
    console.warn("[voice] Puter could not speak:", e.message);
  }
  return null;
}
