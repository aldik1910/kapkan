// Cloudflare Worker for «Қақпан»: Tavily search + Gemini proxy.
// Secrets (Settings → Variables and Secrets): TAVILY_KEY, GEMINI_KEY. Keys never live in the repo.
const ALLOWED = ['https://aldik1910.github.io'];
const GURL = 'https://generativelanguage.googleapis.com/v1beta/';
let cachedModel = null;

function cors(origin) {
  const o = ALLOWED.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || '') ? origin : ALLOWED[0];
  return {
    'Access-Control-Allow-Origin': o,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (data, status, origin) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });

async function listModels(key) {
  if (cachedModel) return cachedModel;
  const r = await fetch(GURL + 'models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error('models ' + r.status);
  const d = await r.json();
  const ok = (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', ''));
  // Как в «Скептик места»: сначала бесплатные быстрые модели (Flash-Lite: 500 запросов в день).
  const FREE = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-3.6-flash', 'gemini-3.8-flash'];
  const free = FREE.filter(m => ok.includes(m));
  const bad = /(image|tts|audio|live|embed|vision|thinking|learnlm|gemma|aqa|robotics|computer-use|native|transcribe|banana|omni)/i;
  const ver = n => parseFloat((n.match(/gemini-(\d+(\.\d+)?)/) || [0, 0])[1]);
  const rest = ok.filter(n => /^gemini-/.test(n) && /flash/.test(n) && !bad.test(n) && !free.includes(n) && !/preview|exp/.test(n)).sort((a, b) => ver(b) - ver(a));
  cachedModel = [...free, ...rest];
  if (!cachedModel.length) cachedModel = ok.slice(0, 3);
  return cachedModel;
}

async function callGemini(key, model, prompt) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 40000);
  try {
    const r = await fetch(GURL + 'models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.7, maxOutputTokens: 8192 },
      }),
    });
    const text = await r.text();
    return { status: r.status, text };
  } catch (e) {
    return { status: 504, text: 'timeout or network: ' + e.message };
  } finally { clearTimeout(timer); }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400, origin); }

    // Gemini: { gemini: "ping" } or { gemini: { prompt } }
    const GKEY = env.GEMINI_KEY || env.Gemini_Key || env.gemini_key;
    if (body.gemini) {
      if (!GKEY) return json({ error: 'no_key' }, 503, origin);
      if (origin && !cors(origin)['Access-Control-Allow-Origin'].startsWith(origin)) return json({ error: 'forbidden' }, 403, origin);
      let models;
      try { models = env.GEMINI_MODEL ? [env.GEMINI_MODEL] : await listModels(GKEY); } catch (e) { return json({ error: 'upstream', detail: String(e.message) }, 502, origin); }
      if (body.gemini === 'ping') return json({ ok: true, model: models[0], candidates: models.slice(0, 4) }, 200, origin);
      const prompt = String(body.gemini.prompt || '').slice(0, 30000);
      if (!prompt) return json({ error: 'missing_prompt' }, 400, origin);
      const tries = [];
      for (const model of models.slice(0, 3)) {
        const res = await callGemini(GKEY, model, prompt);
        if (res.status === 200) {
          if (tries.length) { cachedModel = [model, ...models.filter(m => m !== model)]; }
          return new Response(res.text, { status: 200, headers: { 'Content-Type': 'application/json', 'X-Model': model, ...cors(origin) } });
        }
        tries.push({ model, status: res.status, detail: res.text.slice(0, 200) });
      }
      const limited = tries.every(t => t.status === 429);
      return json({ error: limited ? 'rate_limited' : 'upstream', tries }, limited ? 429 : 502, origin);
    }

    // Tavily: { query, max_results }
    const { query, max_results = 5 } = body;
    if (!query) return json({ error: 'missing_query' }, 400, origin);
    if (!env.TAVILY_KEY) return json({ error: 'no_key' }, 500, origin);
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: env.TAVILY_KEY, query, max_results, search_depth: 'basic', include_answer: true }),
    });
    return json(await r.json(), r.status, origin);
  },
};
