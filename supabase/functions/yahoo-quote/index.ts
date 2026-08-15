// Supabase Edge Function: proxies a single-symbol quote from Yahoo Finance's public chart endpoint.
// Deployed via the Supabase Dashboard (Edge Functions → Deploy a new function → Via Editor) — no CLI needed.
//
// Why this exists: Yahoo Finance's endpoints don't send CORS headers, so a browser can't call them
// directly (fetch() fails with "Failed to fetch"). Deno running server-side isn't a browser, so it
// isn't subject to CORS at all — it can call Yahoo directly. This function just re-serves that data
// with CORS headers added, so patrimonio.html can call it from the browser.
//
// Covers both stocks/ETFs (including exchanges outside the US, e.g. HOT.DE) and crypto (e.g. BTC-USD),
// and — unlike guessing the currency from the ticker suffix — Yahoo tells us the real currency directly.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  const url = new URL(req.url);
  const symbol = url.searchParams.get("symbol");
  if (!symbol) {
    return new Response(JSON.stringify({ error: "Missing symbol parameter" }), {
      status: 400,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  try {
    const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`;
    const res = await fetch(yahooUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
    const json = await res.json();

    const result = json?.chart?.result?.[0];
    if (!result) {
      return new Response(JSON.stringify({ error: "Symbol not found" }), {
        status: 404,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const meta = result.meta;
    const price = meta.regularMarketPrice;
    const prevClose = meta.chartPreviousClose ?? meta.previousClose;
    const changePercent = (typeof price === "number" && typeof prevClose === "number" && prevClose !== 0)
      ? ((price - prevClose) / prevClose) * 100
      : null;

    return new Response(JSON.stringify({
      symbol: meta.symbol,
      currency: meta.currency,
      price,
      changePercent,
    }), {
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }
});
