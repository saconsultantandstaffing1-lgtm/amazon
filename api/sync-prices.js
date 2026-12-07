/**
 * ====================================================================
 * VERCEL SERVERLESS CRON: AUTO-SYNC AMAZON PRICES VIA RAINFOREST API
 * ====================================================================
 * Runs daily via Vercel Cron (vercel.json) or manual GET/POST trigger.
 * Fetches the oldest-updated products from Supabase, looks up current
 * prices on Amazon via Rainforest API, and updates Supabase deals.
 *
 * Required Environment Variable in Vercel:
 *   RAINFOREST_API_KEY = your Rainforest API key
 *
 * Optional Environment Variables:
 *   SYNC_BATCH_SIZE = number of products per run (default: 3, max: 25)
 *   CRON_SECRET     = optional bearer token to protect the endpoint
 *   SUPABASE_URL    = defaults to project Supabase URL
 *   SUPABASE_KEY    = defaults to project Supabase anon key
 */

const DEFAULT_SUPABASE_URL = 'https://woqpulfstdwxtrxnfrfn.supabase.co';
const DEFAULT_SUPABASE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndvcXB1bGZzdGR3eHRyeG5mcmZuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAxNzc1MjYsImV4cCI6MjEwNTc1MzUyNn0.tiXR4fI3KtMHWR7Iz8rMWqyFYdnEvtCEtOxYmHnKVq4';

function extractAsin(deal) {
  if (deal.asin && /^[A-Z0-9]{10}$/i.test(deal.asin.trim())) {
    return deal.asin.trim().toUpperCase();
  }
  const url = deal.affiliate_url || '';
  const patterns = [
    /\/dp\/([A-Z0-9]{10})/i,
    /\/gp\/product\/([A-Z0-9]{10})/i,
    /\/gp\/aw\/d\/([A-Z0-9]{10})/i,
    /[?&]pd_rd_i=([A-Z0-9]{10})/i
  ];
  for (const regex of patterns) {
    const match = url.match(regex);
    if (match && match[1]) {
      return match[1].toUpperCase();
    }
  }
  return null;
}

function parseNumericPrice(priceStr) {
  if (typeof priceStr === 'number') return Number.isFinite(priceStr) ? priceStr : NaN;
  if (!priceStr) return NaN;
  const cleaned = String(priceStr).replace(/[^0-9.]/g, '');
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : NaN;
}

function formatPrice(value, raw, symbol = '$') {
  if (raw && typeof raw === 'string' && !raw.includes('\n') && raw.length <= 20) {
    return raw.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `${symbol}${value.toFixed(2)}`;
  }
  return '';
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers.authorization || '';
    if (authHeader !== `Bearer ${cronSecret}` && req.query.secret !== cronSecret) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  const rainforestKey = process.env.RAINFOREST_API_KEY;
  if (!rainforestKey) {
    return res.status(500).json({
      error: 'Missing RAINFOREST_API_KEY environment variable in Vercel settings.'
    });
  }

  const supabaseUrl = (process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
  const supabaseKey = process.env.SUPABASE_KEY || DEFAULT_SUPABASE_KEY;

  const requestedLimit = parseInt(req.query.limit || process.env.SYNC_BATCH_SIZE || '3', 10);
  const batchSize = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 3, 1), 25);

  // Optional list of specific deal IDs (?ids=deal-1,deal-2 or JSON body { ids: [...] })
  let rawIds = [];
  if (typeof req.query.ids === 'string' && req.query.ids.trim()) {
    rawIds = req.query.ids.split(',').map(s => s.trim()).filter(Boolean);
  } else if (req.body && Array.isArray(req.body.ids)) {
    rawIds = req.body.ids.map(s => String(s).trim()).filter(Boolean);
  } else if (req.body && typeof req.body.ids === 'string' && req.body.ids.trim()) {
    rawIds = req.body.ids.split(',').map(s => s.trim()).filter(Boolean);
  }
  const selectedIds = [...new Set(rawIds)].slice(0, 25);

  const supabaseHeaders = {
    apikey: supabaseKey,
    Authorization: `Bearer ${supabaseKey}`,
    'Content-Type': 'application/json'
  };

  try {
    // 1. Fetch deals ordered oldest-updated first so every run rotates fairly
    const dealsRes = await fetch(
      `${supabaseUrl}/rest/v1/deals?select=id,title,original_price,deal_price,discount,affiliate_url,updated_at&order=updated_at.asc`,
      { headers: supabaseHeaders }
    );

    if (!dealsRes.ok) {
      const errText = await dealsRes.text();
      return res.status(502).json({ error: 'Failed to fetch deals from Supabase', details: errText });
    }

    const allDeals = await dealsRes.json();
    const results = [];
    let syncableDeals = [];

    if (selectedIds.length > 0) {
      const selectedSet = new Set(selectedIds);
      const chosenDeals = allDeals.filter(d => selectedSet.has(String(d.id)));
      for (const deal of chosenDeals) {
        const asin = extractAsin(deal);
        if (asin) {
          syncableDeals.push({ deal, asin });
        } else {
          results.push({
            id: deal.id,
            title: deal.title,
            status: 'skipped',
            reason: 'No Amazon ASIN found in affiliate_url'
          });
        }
      }
    } else {
      syncableDeals = allDeals
        .map(deal => ({ deal, asin: extractAsin(deal) }))
        .filter(item => Boolean(item.asin))
        .slice(0, batchSize);
    }

    if (syncableDeals.length === 0) {
      return res.status(200).json({
        success: true,
        message: selectedIds.length > 0
          ? 'Selected products do not have an Amazon ASIN in their link.'
          : 'No deals with an Amazon ASIN found to sync.',
        processed: results.length,
        updatedCount: 0,
        results
      });
    }

    let creditsRemaining = null;

    // 2. Fetch live Amazon price per ASIN from Rainforest API and update Supabase
    for (const { deal, asin } of syncableDeals) {
      try {
        const rfUrl =
          `https://api.rainforestapi.com/request?api_key=${encodeURIComponent(rainforestKey)}` +
          `&type=product&amazon_domain=amazon.com&asin=${encodeURIComponent(asin)}`;

        const rfRes = await fetch(rfUrl);
        const rfData = await rfRes.json();

        if (rfData && rfData.request_info && rfData.request_info.credits_remaining !== undefined) {
          creditsRemaining = rfData.request_info.credits_remaining;
        }

        if (!rfRes.ok || !rfData.request_info?.success || !rfData.product) {
          // If Rainforest responded normally (e.g., unavailable/invalid ASIN), bump updated_at so it doesn't block the queue
          if (rfRes.ok && rfRes.status === 200) {
            await fetch(`${supabaseUrl}/rest/v1/deals?id=eq.${encodeURIComponent(deal.id)}`, {
              method: 'PATCH',
              headers: supabaseHeaders,
              body: JSON.stringify({ updated_at: new Date().toISOString() })
            }).catch(() => {});
          }
          results.push({
            id: deal.id,
            asin,
            status: 'skipped',
            reason: rfData?.request_info?.message || `Rainforest HTTP ${rfRes.status}`
          });
          continue;
        }

        const buybox = rfData.product.buybox_winner;
        const priceObj = buybox?.price;
        const rrpObj = buybox?.rrp;

        const nowIso = new Date().toISOString();
        const updatePayload = { updated_at: nowIso };

        if (priceObj && typeof priceObj.value === 'number') {
          const newDealPrice = formatPrice(priceObj.value, priceObj.raw, priceObj.symbol || '$');
          updatePayload.deal_price = newDealPrice;

          const rrpVal = parseNumericPrice(rrpObj?.value);
          const existingOrigVal = parseNumericPrice(deal.original_price);

          if (Number.isFinite(rrpVal) && rrpVal > priceObj.value) {
            updatePayload.original_price = formatPrice(rrpVal, rrpObj?.raw, rrpObj?.symbol || '$');
            const pct = Math.round(((rrpVal - priceObj.value) / rrpVal) * 100);
            updatePayload.discount = pct > 0 ? `${pct}% OFF` : '';
          } else if (Number.isFinite(existingOrigVal) && existingOrigVal > priceObj.value) {
            updatePayload.original_price = deal.original_price;
            const pct = Math.round(((existingOrigVal - priceObj.value) / existingOrigVal) * 100);
            updatePayload.discount = pct > 0 ? `${pct}% OFF` : '';
          } else {
            updatePayload.original_price = '';
            updatePayload.discount = '';
          }
        }

        const patchRes = await fetch(
          `${supabaseUrl}/rest/v1/deals?id=eq.${encodeURIComponent(deal.id)}`,
          {
            method: 'PATCH',
            headers: supabaseHeaders,
            body: JSON.stringify(updatePayload)
          }
        );

        if (!patchRes.ok) {
          const patchErr = await patchRes.text();
          results.push({ id: deal.id, asin, status: 'db_error', reason: patchErr });
          continue;
        }

        results.push({
          id: deal.id,
          title: deal.title,
          asin,
          status: updatePayload.deal_price ? 'updated' : 'checked_no_price',
          oldPrice: deal.deal_price || '',
          newPrice: updatePayload.deal_price || deal.deal_price || ''
        });
      } catch (itemErr) {
        results.push({ id: deal.id, asin, status: 'error', reason: itemErr.message });
      }
    }

    return res.status(200).json({
      success: true,
      processed: results.length,
      creditsRemaining,
      results
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected error during price sync' });
  }
};
