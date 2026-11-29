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

async function pickModel(key, preferred) {
  if (preferred) return preferred;
  if (cachedModel) return cachedModel;
  const r = await fetch(GURL + 'models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error('models ' + r.status);
  const d = await r.json();
  const ok = (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', ''));
  const flash = ok.filter(n => /flash/.test(n) && !/lite|image|tts|live|audio|embed|thinking/.test(n));
  const ver = n => parseFloat((n.match(/(\d+(\.\d+)?)/) || [0, 0])[1]);
  const rank = l => l.sort((a, b) => ver(b) - ver(a) || (/preview|exp/.test(a) ? 1 : 0) - (/preview|exp/.test(b) ? 1 : 0));
  cachedModel = rank(flash.filter(n => !/preview|exp/.test(n)))[0] || rank(flash)[0] || ok[0];
  return cachedModel;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400, origin); }

    // Gemini: { gemini: "ping" } or { gemini: { prompt } }
    if (body.gemini) {
      if (!env.GEMINI_KEY) return json({ error: 'no_key' }, 503, origin);
      if (origin && !cors(origin)['Access-Control-Allow-Origin'].startsWith(origin)) return json({ error: 'forbidden' }, 403, origin);
      let model;
      try { model = await pickModel(env.GEMINI_KEY, env.GEMINI_MODEL); } catch (e) { return json({ error: 'upstream' }, 502, origin); }
      if (body.gemini === 'ping') return json({ ok: true, model }, 200, origin);
      const prompt = String(body.gemini.prompt || '').slice(0, 30000);
      if (!prompt) return json({ error: 'missing_prompt' }, 400, origin);
      const r = await fetch(GURL + 'models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.7 },
        }),
      });
      if (!r.ok) { if (r.status === 404) cachedModel = null; return json({ error: r.status === 429 ? 'rate_limited' : 'upstream' }, r.status === 429 ? 429 : 502, origin); }
      return json(await r.json(), 200, origin);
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
