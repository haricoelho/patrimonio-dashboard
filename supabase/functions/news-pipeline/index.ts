// Supabase Edge Function: fetches Google News RSS for a fixed list of tickers,
// classifies each new article's sentiment/impact with Claude, and publishes the
// high-impact ones to the news_alerts table. Triggered by the "Fetch news now"
// button in the dashboard's Market tab — a server-side port of the local Python
// pipeline (pipeline.py in the separate stock_news_monitor project), so the
// Anthropic key never has to live in the browser.
//
// Requires two secrets set in the Supabase Dashboard (Edge Functions → Secrets):
//   ANTHROPIC_API_KEY          — same key used by the local Python monitor
//   SUPABASE_SERVICE_ROLE_KEY  — used internally to write past RLS; never sent to the browser
// SUPABASE_URL is already auto-provided to every Edge Function, no need to set it.
//
// Ticker list is NOT hardcoded — the dashboard sends it in the request body,
// built from whichever assets already have a "Ticker" filled in (the same field
// used for real-time quotes). This means adding a ticker to an asset in
// Investment groups automatically makes it get monitored for news too, with no
// separate list to keep in sync.
//
// No RSS/XML parsing library is used on purpose (avoids relying on an npm import
// resolving correctly on deploy) — Google News RSS is simple/stable enough that a
// small regex-based extractor is more predictable here.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const MAX_TICKERS_PER_RUN = 40; // sanity cap in case the request body is ever malformed/tampered with
const MAX_ENTRIES_PER_FEED = 15;
const IMPACT_ALERT_THRESHOLD = 70;
const ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const CLASSIFY_CONCURRENCY = 5;

const SYSTEM_PROMPT =
  "Voce e um analista financeiro especializado em avaliar noticias sobre ativos " +
  "financeiros (acoes, ETFs, ETCs, titulos de renda fixa e criptomoedas) e o " +
  "quanto cada noticia pode afetar o preco ou a cota do ativo no curto prazo. " +
  "Seja objetivo e conservador nas notas de impacto: reserve valores altos (acima " +
  "de 70) para eventos realmente relevantes, como decisoes de juros de bancos " +
  "centrais, dados de inflacao, resultados trimestrais, fusoes e aquisicoes, " +
  "trocas de CEO, escandalos, mudancas regulatorias, guidance, processos " +
  "judiciais grandes, eventos de halving ou regulacao de criptomoedas, e grandes " +
  "movimentos no preco do ouro ou dos titulos do Tesouro americano. Noticias " +
  "genericas, repetitivas ou de opiniao de terceiros devem receber notas baixas.";

const CLASSIFY_TOOL = {
  name: "classify_news",
  description:
    "Classifica o sentimento e o potencial de impacto no preco/cota de uma " +
    "noticia sobre um ativo financeiro (acao, ETF, ETC, titulo de renda fixa " +
    "ou criptomoeda).",
  input_schema: {
    type: "object",
    properties: {
      sentiment: { type: "string", enum: ["positivo", "negativo", "neutro"], description: "Sentimento geral da noticia em relacao ao ativo." },
      impact_level: { type: "string", enum: ["baixo", "medio", "alto"], description: "Potencial de impacto da noticia no preco/cota do ativo no curto prazo." },
      impact_score: { type: "integer", description: "Nota de 0 a 100 do potencial de impacto no preco (0 = irrelevante, 100 = extremamente relevante)." },
      reasoning: { type: "string", description: "Explicacao objetiva, em uma frase, do motivo dessa classificacao." },
    },
    required: ["sentiment", "impact_level", "impact_score", "reasoning"],
  },
};

interface FeedEntry { ticker: string; company: string; title: string; link: string; pubDate: string; description: string; }
interface Classification { sentiment: string; impact_level: string; impact_score: number; reasoning: string; }

function buildFeedUrl(query: string): string {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
}

function stripCdata(s: string): string {
  const m = s.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  return m ? m[1] : s;
}
function decodeXmlEntities(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}
function stripHtmlTags(s: string): string {
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function parseRssItems(xml: string, ticker: string, company: string): FeedEntry[] {
  const blocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  return blocks.slice(0, MAX_ENTRIES_PER_FEED).map((block) => {
    const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "";
    const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "";
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "";
    const desc = (block.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || "";
    return {
      ticker,
      company,
      title: decodeXmlEntities(stripCdata(title)).trim(),
      link: decodeXmlEntities(stripCdata(link)).trim(),
      pubDate: pubDate.trim(),
      description: stripHtmlTags(decodeXmlEntities(stripCdata(desc))).trim(),
    };
  }).filter((e) => e.link);
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function classifyNews(entry: FeedEntry, apiKey: string): Promise<Classification> {
  const userContent =
    `Ativo: ${entry.company} (${entry.ticker})\n` +
    `Titulo da noticia: ${entry.title}\n` +
    `Resumo: ${entry.description || "(sem resumo disponivel)"}\n\n` +
    "Classifique esta noticia.";
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: 400,
        system: SYSTEM_PROMPT,
        tools: [CLASSIFY_TOOL],
        tool_choice: { type: "tool", name: "classify_news" },
        messages: [{ role: "user", content: userContent }],
      }),
    });
    const json = await res.json();
    const block = (json.content || []).find((b: any) => b.type === "tool_use" && b.name === "classify_news");
    if (!block) throw new Error(json.error?.message || "No tool_use returned");
    const result = block.input as Classification;
    result.impact_score = Math.max(0, Math.min(100, Math.round(Number(result.impact_score) || 0)));
    return result;
  } catch (err) {
    return { sentiment: "neutro", impact_level: "baixo", impact_score: 0, reasoning: `Falha ao classificar via Anthropic API: ${err}` };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anthropicKey || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: "Server not configured: missing ANTHROPIC_API_KEY or SUPABASE_SERVICE_ROLE_KEY secret in the Edge Function's settings." }), {
      status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const authHeader = req.headers.get("Authorization") || "";
  const anonKey = req.headers.get("apikey") || "";
  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { Authorization: authHeader, apikey: anonKey } });
  if (!userRes.ok) {
    return new Response(JSON.stringify({ error: "Not authenticated. Sign in via Cloud sync first." }), {
      status: 401, headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
  const user = await userRes.json();
  const userId = user.id as string;

  let body: { tickers?: { ticker?: string; company?: string }[] } = {};
  try { body = await req.json(); } catch (_err) { /* no body sent */ }
  const tickerMap = new Map<string, string>();
  for (const t of body.tickers || []) {
    const ticker = String(t?.ticker || "").trim().toUpperCase();
    if (!ticker || tickerMap.has(ticker)) continue;
    tickerMap.set(ticker, String(t?.company || ticker).trim() || ticker);
    if (tickerMap.size >= MAX_TICKERS_PER_RUN) break;
  }
  if (tickerMap.size === 0) {
    return new Response(JSON.stringify({ error: "No tickers to track — add a Ticker to an asset in Investment groups first." }), {
      status: 400, headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
  const TICKERS: Record<string, { company: string; query: string }> = {};
  for (const [ticker, company] of tickerMap) {
    TICKERS[ticker] = { company, query: `${company} OR ${ticker}` };
  }

  const stats = { fetched: 0, new: 0, classified: 0, alerts: 0, errors: 0 };

  // One request to fetch every link we've already processed for this user, so we
  // never re-fetch/re-classify (and re-pay for) the same article twice.
  const seenRes = await fetch(`${supabaseUrl}/rest/v1/news_seen?user_id=eq.${userId}&select=link`, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
  });
  const seenLinks = new Set<string>(seenRes.ok ? (await seenRes.json()).map((r: any) => r.link) : []);

  // Fetch all feeds in parallel — this is the slow part if done serially.
  const feedResults = await Promise.all(
    Object.entries(TICKERS).map(async ([ticker, info]) => {
      try {
        const res = await fetch(buildFeedUrl(info.query), { headers: { "User-Agent": "Mozilla/5.0" } });
        const xml = await res.text();
        return parseRssItems(xml, ticker, info.company);
      } catch (_err) {
        stats.errors++;
        return [] as FeedEntry[];
      }
    })
  );

  const seenThisRun = new Set<string>();
  const candidates: FeedEntry[] = [];
  for (const entries of feedResults) {
    stats.fetched += entries.length;
    for (const entry of entries) {
      if (seenLinks.has(entry.link) || seenThisRun.has(entry.link)) continue;
      seenThisRun.add(entry.link);
      candidates.push(entry);
    }
  }
  stats.new = candidates.length;

  // Classify with limited concurrency — sequential would risk the 150s wall-clock limit.
  const classifications = await mapWithConcurrency(candidates, CLASSIFY_CONCURRENCY, (entry) => classifyNews(entry, anthropicKey));
  stats.classified = classifications.length;

  const nowIso = new Date().toISOString();
  const seenRows = candidates.map((entry) => ({ user_id: userId, link: entry.link }));
  const alertRows: any[] = [];
  candidates.forEach((entry, i) => {
    const c = classifications[i];
    const isHighImpact = c.impact_level === "alto" || c.impact_score >= IMPACT_ALERT_THRESHOLD;
    if (isHighImpact) {
      alertRows.push({
        user_id: userId, ticker: entry.ticker, company: entry.company, title: entry.title, link: entry.link,
        published: entry.pubDate || null, summary: entry.description || null,
        sentiment: c.sentiment, impact_level: c.impact_level, impact_score: c.impact_score, reasoning: c.reasoning,
        fetched_at: nowIso,
      });
    }
  });
  stats.alerts = alertRows.length;

  if (seenRows.length > 0) {
    await fetch(`${supabaseUrl}/rest/v1/news_seen`, {
      method: "POST",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(seenRows),
    });
  }
  if (alertRows.length > 0) {
    await fetch(`${supabaseUrl}/rest/v1/news_alerts`, {
      method: "POST",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(alertRows),
    });
  }

  return new Response(JSON.stringify(stats), { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
});
