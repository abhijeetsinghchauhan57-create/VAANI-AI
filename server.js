// Vaani AI server. Keeps the Gemini key secret and does: speech -> language detection -> translation, and text -> voice.
// The key is read ONLY from the environment (.env through Docker Compose). Never type a key into this file.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 80);
const KEY = String(process.env.GEMINI_API_KEY || "").trim();
const HAS_KEY = KEY !== "" && KEY !== "your_key_here";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const THINK = String(process.env.GEMINI_THINKING || "minimal").toLowerCase(); // minimal | low | medium | high | off
const TTS_MODEL = process.env.GEMINI_TTS_MODEL || "gemini-3.1-flash-tts-preview";
const VOICE = process.env.GEMINI_VOICE || "Kore";
const TIMEOUT_MS = 25000;

const FILES = {
  "/": "index.html", "/index.html": "index.html", "/manifest.json": "manifest.json", "/sw.js": "sw.js",
  "/icon-192.png": "icon-192.png", "/icon-512.png": "icon-512.png"
};
const TYPES = { ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".png": "image/png" };

function log(m) { console.log(new Date().toISOString().slice(11, 19) + " " + m); }
function clean(t) { return HAS_KEY ? String(t || "").split(KEY).join("[hidden]").slice(0, 400) : String(t || "").slice(0, 400); }
function send(res, status, type, body) { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); }
function sendJson(res, status, data) { send(res, status, "application/json; charset=utf-8", JSON.stringify(data)); }

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let data = "", size = 0;
    req.setEncoding("utf8");
    req.on("data", function (c) {
      size += Buffer.byteLength(c, "utf8");
      if (size > 12 * 1024 * 1024) { reject(new Error("body_too_large")); req.destroy(); return; }
      data += c;
    });
    req.on("end", function () { resolve(data); });
    req.on("error", reject);
  });
}

// One call to Gemini with a timeout. Errors never contain the key.
async function callGemini(model, body, label) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", {
      method: "POST", signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify(body)
    });
    if (!r.ok) {
      const e = new Error("upstream"); e.status = r.status; e.detail = clean(await r.text());
      log(label + " FAILED status " + r.status + " after " + (Date.now() - t0) + "ms: " + e.detail.slice(0, 160));
      throw e;
    }
    const j = await r.json();
    log(label + " ok in " + (Date.now() - t0) + "ms");
    return j;
  } catch (err) {
    if (err.message === "upstream") throw err;
    if (err.name === "AbortError") { log(label + " TIMEOUT after " + TIMEOUT_MS + "ms"); throw new Error("timeout"); }
    log(label + " NETWORK ERROR: " + clean(err.message) + (err.cause ? " (" + clean(err.cause.code || err.cause.message) + ")" : ""));
    throw new Error("network");
  } finally { clearTimeout(timer); }
}

// Fast text/audio generation: thinking kept minimal; if the model rejects that setting, retry without it.
async function generate(parts, label) {
  const cfg = { temperature: 0.15, responseMimeType: "application/json" };
  const withThink = THINK !== "off" ? Object.assign({}, cfg, { thinkingConfig: { thinkingLevel: THINK } }) : cfg;
  try {
    return await callGemini(MODEL, { contents: [{ parts: parts }], generationConfig: withThink }, label);
  } catch (e) {
    if (e.message === "upstream" && e.status === 400 && THINK !== "off") {
      log(label + " retrying without the thinking setting");
      return await callGemini(MODEL, { contents: [{ parts: parts }], generationConfig: cfg }, label + "-retry");
    }
    throw e;
  }
}

function modelJson(response) {
  const parts = (((response.candidates || [])[0] || {}).content || {}).parts || [];
  const text = parts.map(function (p) { return p.text || ""; }).join("").replace(/```json|```/g, "").trim();
  if (!text) throw new Error("empty_model_response");
  return JSON.parse(text);
}
function code(v) { return String(v || "").trim().slice(0, 24); }

async function translateAudio(b) {
  const my = String(b.my || "Hindi").slice(0, 80), other = String(b.other || "").slice(0, 80);
  const audio = String(b.audio || "");
  if (!audio || audio.length > 11 * 1024 * 1024) throw new Error("bad_audio");

  const prompt = [
    "You are Vaani AI, an interpreter for a two-person conversation.",
    "Main user's language: " + my + (b.myCode ? " (" + code(b.myCode) + ")" : "") + ". Other person's language so far: " + (other || "unknown") + ".",
    "1. Listen to the audio and detect the language actually spoken. Name regional languages and dialects separately from Hindi when you are confident (Bhojpuri, Bagheli, Awadhi, Bundeli, Maithili, Marwari and so on). Use ISO 639 codes (3 letters when there is no 2-letter code).",
    "2. Transcribe what was said in its original script.",
    "3. If the spoken language is the main user's language, translate into the other person's language (English if unknown). Otherwise translate into the main user's language.",
    "4. Translate the meaning naturally. Keep names, numbers, negation and medical details exact. Never add information. Write in the usual script of the target language.",
    'Reply with ONLY this JSON: {"speech":true,"language_code":"","language_name":"","transcript":"","speaker":"me or other","translated_to_code":"","translated_to_name":"","translation":""}',
    'If there is no clear human speech, reply {"speech":false}.'
  ].join("\n");

  const j = await generate([{ inline_data: { mime_type: "audio/wav", data: audio } }, { text: prompt }], "translate");
  const r = modelJson(j);
  if (!r || r.speech !== true) return { speech: false };
  const out = {
    speech: true,
    language_code: code(r.language_code), language_name: String(r.language_name || "Unknown").slice(0, 80),
    transcript: String(r.transcript || "").slice(0, 4000), speaker: r.speaker === "me" ? "me" : "other",
    translated_to_code: code(r.translated_to_code), translated_to_name: String(r.translated_to_name || my).slice(0, 80),
    translation: String(r.translation || "").slice(0, 4000)
  };
  if (!out.translation) throw new Error("incomplete_translation");
  return out;
}

async function speakText(b) {
  const text = String(b.text || "").trim().slice(0, 1000);
  if (!text) throw new Error("empty_text");
  const lang = String(b.languageName || "").trim().slice(0, 80);
  const instruction = (lang ? "Say this clearly in a calm natural voice, in " + lang + ", exactly as written: " : "Say this clearly in a calm natural voice, exactly as written: ") + text;
  const j = await callGemini(TTS_MODEL, {
    contents: [{ parts: [{ text: instruction }] }],
    generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } } }
  }, "voice");
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  const p = parts.find(function (x) { return x.inlineData || x.inline_data; });
  if (!p) throw new Error("no_audio");
  return (p.inlineData || p.inline_data).data;
}

function fail(res, error) {
  if (error.message === "upstream") return sendJson(res, 502, { error: "upstream", status: error.status, detail: error.detail });
  if (error.message === "timeout") return sendJson(res, 504, { error: "timeout" });
  if (error.message === "network") return sendJson(res, 502, { error: "network" });
  if (error.message === "body_too_large") return sendJson(res, 413, { error: "body_too_large" });
  if (error.message === "bad_audio") return sendJson(res, 400, { error: "bad_request" });
  log("error: " + clean(error.message));
  return sendJson(res, 500, { error: "server_error", detail: clean(error.message) });
}

http.createServer(async function (req, res) {
  const url = String(req.url || "/").split("?")[0];

  if (req.method === "GET" && url === "/api/status") return sendJson(res, 200, { hasKey: HAS_KEY, model: MODEL, thinking: THINK, ttsModel: TTS_MODEL });

  // Open http://localhost:8080/api/selftest to check the key, the model and the speed (use ?voice=1 to test the voice too)
  if (req.method === "GET" && url === "/api/selftest") {
    if (!HAS_KEY) return sendJson(res, 200, { ok: false, problem: "The server does not have the key. Check .env and restart Docker." });
    const t0 = Date.now(), q = String(req.url).indexOf("voice=1") >= 0;
    try {
      const j = await generate([{ text: 'Translate to English. Reply with JSON {"translation":""} only: नमस्ते, आप कैसे हैं?' }], "selftest");
      const out = { ok: true, model: MODEL, thinking: THINK, translateMs: Date.now() - t0, sample: modelJson(j).translation };
      if (q) { const t1 = Date.now(); const a = await speakText({ text: "Hello", languageName: "English" }); out.voiceMs = Date.now() - t1; out.voiceBytes = a.length; }
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, 200, { ok: false, problem: e.message === "upstream" ? "Google rejected the request (status " + e.status + ")" : e.message === "network" ? "The server cannot reach Google. Check the internet, VPN or firewall, then restart Docker Desktop." : e.message === "timeout" ? "Google did not answer within " + TIMEOUT_MS / 1000 + " seconds." : "Unexpected error", status: e.status, detail: e.detail });
    }
  }

  if (req.method === "POST" && (url === "/api/translate-audio" || url === "/api/speak")) {
    if (!HAS_KEY) return sendJson(res, 503, { error: "key_not_set" });
    try {
      const body = JSON.parse(await readBody(req));
      if (url === "/api/speak") {
        if (!body.text) return sendJson(res, 400, { error: "bad_request" });
        return sendJson(res, 200, { audio: await speakText(body), mime: "audio/pcm;rate=24000" });
      }
      if (!body.audio || !body.my) return sendJson(res, 400, { error: "bad_request" });
      return sendJson(res, 200, await translateAudio(body));
    } catch (e) {
      if (e instanceof SyntaxError) return sendJson(res, 502, { error: "bad_model_output" });
      return fail(res, e);
    }
  }

  if (req.method === "GET" && FILES[url]) {
    const file = path.join(__dirname, FILES[url]);
    return fs.readFile(file, function (err, data) {
      if (err) return send(res, 404, "text/plain; charset=utf-8", "Not found");
      send(res, 200, TYPES[path.extname(file)] || "application/octet-stream", data);
    });
  }
  send(res, 404, "text/plain; charset=utf-8", "Not found");
}).listen(PORT, function () {
  log("Vaani AI running on port " + PORT + (HAS_KEY ? " (Gemini key set, model " + MODEL + ", thinking " + THINK + ")" : " (Gemini key NOT set)"));
});