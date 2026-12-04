/**
 * AI Service Layer for Finora.
 * - Uses GEMINI_API_KEY when configured on the server (keeps API keys off the client).
 * - Falls back to a fast quantitative ledger analyzer when no external AI key is set.
 */

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

async function callGemini(prompt, jsonMode = false) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      ...(jsonMode ? { responseMimeType: 'application/json' } : {})
    }
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

export function isAiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

export async function aiParseEntry({ text, currency = 'INR', categories = [], accounts = [], today }) {
  if (!isAiConfigured()) {
    return {
      provider: 'local-fallback',
      llmEnabled: false,
      parsed: null,
      message: 'GEMINI_API_KEY not configured on server; using instant client parser.'
    };
  }

  const prompt = [
    'Parse this personal finance entry into strict JSON.',
    `Today: ${today}`,
    `Default currency: ${currency}`,
    `Valid categories: ${categories.join(', ')}`,
    `Valid accounts: ${accounts.join(', ')}`,
    `Input: ${JSON.stringify(text)}`,
    'Return JSON object with keys: type ("expense"|"income"|"transfer"), amount (number), txCurrency (3-letter code), date (YYYY-MM-DD), category (string), description (string), tags (string[]), recurring (boolean).'
  ].join('\n');

  const raw = await callGemini(prompt, true);
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  return {
    provider: GEMINI_MODEL,
    llmEnabled: true,
    parsed
  };
}

export async function aiAnswerQuestion({ question, context }) {
  const { ym, currency, income, expense, net, savingsRate, topCategories, txCount, recurringMonthly } = context;

  if (isAiConfigured()) {
    const prompt = [
      'You are Finora AI, a concise, accurate personal finance assistant.',
      `User currency: ${currency}. Active month: ${ym}.`,
      `Summary: Income=${income}, Expenses=${expense}, Net=${net}, SavingsRate=${savingsRate === null ? 'N/A' : savingsRate.toFixed(1) + '%'}, Transactions=${txCount}, MonthlyRecurring=${recurringMonthly}.`,
      `Top expense categories: ${topCategories.map(c => `${c.category}: ${c.amount}`).join('; ') || 'None'}.`,
      `Recent sample items: ${JSON.stringify(context.sample || [])}`,
      `User question: ${question}`,
      'Answer clearly in 2-5 concise sentences using the provided numbers. Do not invent transactions.'
    ].join('\n');

    const reply = await callGemini(prompt, false);
    if (reply) {
      return { provider: GEMINI_MODEL, llmEnabled: true, reply };
    }
  }

  // Deterministic quantitative fallback when no LLM API key is configured
  const q = String(question || '').toLowerCase();
  const fmt = n => `${currency} ${Math.round(n * 100) / 100}`;
  const top = topCategories[0];
  let reply = '';

  if (/top|most|biggest|where|spend|category/.test(q)) {
    reply = top
      ? `In ${ym}, your largest spending category is ${top.category} at ${fmt(top.amount)} (${expense ? ((top.amount / expense) * 100).toFixed(0) : 0}% of ${fmt(expense)} total expenses).`
      : `You have no recorded expenses in ${ym} yet.`;
  } else if (/save|saving|rate|retain/.test(q)) {
    reply = savingsRate === null
      ? `No income is recorded for ${ym} yet, so a savings rate cannot be calculated.`
      : `Your savings rate for ${ym} is ${savingsRate.toFixed(1)}% (net ${fmt(net)} on ${fmt(income)} income). Target benchmark is 20%.`;
  } else if (/recurr|sub|fixed/.test(q)) {
    reply = `Your recurring monthly commitments total approximately ${fmt(recurringMonthly)} across detected/marked items.`;
  } else {
    reply = `For ${ym} (${txCount} entries): Income is ${fmt(income)}, Expenses are ${fmt(expense)}, and Net cash flow is ${fmt(net)}.` +
      (top ? ` Top category: ${top.category} (${fmt(top.amount)}).` : '');
  }

  return {
    provider: 'finora-quant-engine',
    llmEnabled: false,
    reply
  };
}
