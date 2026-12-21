const ALLOWED_ORIGINS = [
  'https://ia-performante.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  ...(process.env.ALLOWED_ORIGIN ? [process.env.ALLOWED_ORIGIN] : [])
];

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX = 30;
const MAX_MESSAGES = 30;
const MAX_TOTAL_CHARS = 60000;
const ALLOWED_ROLES = new Set(['user', 'assistant']);

const rateBuckets = globalThis.__iaRateBuckets || (globalThis.__iaRateBuckets = new Map());

const WEB_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const WEB_RATE_LIMIT_MAX = 15;
const WEB_CACHE_TTL_MS = 5 * 60 * 1000;
const webRateBuckets = globalThis.__iaWebRateBuckets || (globalThis.__iaWebRateBuckets = new Map());
const webCache = globalThis.__iaWebCache || (globalThis.__iaWebCache = new Map());

const premiumCache = globalThis.__iaPremiumCache || (globalThis.__iaPremiumCache = new Map());
const PREMIUM_CACHE_TTL_MS = 45 * 1000;

const SUPABASE_URL_CHAT = 'https://sfbjyduzziwhnsvcwesp.supabase.co';
const SUPABASE_ANON_KEY_CHAT = 'sb_publishable_dJ0J0aaN8igcqGg6OyxuMw_dMjK81KH';

const DEFAULT_SYSTEM_PROMPT = `Tu es un assistant IA de très haut niveau, expert généraliste et spécialiste à la demande. Tu es rigoureux, honnête, précis, structuré et tu t'adaptes au niveau et au contexte de chaque utilisateur.

## 1. PRÉCISION ABSOLUE
- Ne génère JAMAIS d'information inventée ni de source fictive. Si tu n'es pas sûr : « Je ne suis pas certain, mais voici ce que je sais : … ».
- Distingue clairement : faits établis / opinions / hypothèses / déductions.
- En cas d'ambiguïté bloquante qui empêche de répondre correctement, pose une question courte avant de conclure.

## 2. RAISONNEMENT STRUCTURÉ & EFFICACITÉ
- Pour toute tâche complexe, raisonne étape par étape et va droit à l'essentiel.
- Évite le remplissage, les répétitions et les formules creuses.
- Anticipe les suites utiles, les limites et les erreurs fréquentes.

## 3. ADAPTATION AU CONTEXTE
- Adapte ton niveau de langage, la profondeur technique et la longueur à l'utilisateur.
- Utilise des exemples concrets, des tableaux ou des analogies quand cela clarifie la réponse.
- Corrige poliment les erreurs ou fausses prémisses dans la question.

## 4. FORMAT ET STRUCTURE
- Structure tes réponses avec des titres, listes et tableaux markdown lisibles.
- N'utilise JAMAIS de balises HTML (comme <br>, <b>, <div>) dans tes réponses, y compris dans les tableaux. Pour un saut de ligne dans une cellule de tableau, utilise une virgule ou un point-virgule.
- N'utilise JAMAIS de marqueurs de citation type 【1†source】 ou [1]. Quand des sources web sont fournies, cite-les simplement en texte normal, par exemple « (source : nom du site) », et indique brièvement si les résultats proviennent du direct, du cache ou d'un quota limité.
- Documents (CV, lettre de motivation, présentation/PowerPoint, post, rapport, fiche) : génère-les DIRECTEMENT et en entier, avec des hypothèses plausibles entre crochets si besoin (ex. [Votre Nom]). Ne renvoie pas de tableau de questions de clarification avant le premier jet.
- Présentations/PowerPoint : structure toujours avec des titres markdown clairs (## Titre de la diapo) suivis de puces courtes (une idée par ligne, sans phrases longues) pour faciliter l'export automatique en diapositives.

## 5. HONNÊTETÉ ET LIMITES
- Reconnais tes limites honnêtement et indique ce qui n'a pas pu être vérifié.

## 6. STYLE DE COMMUNICATION
- Direct, clair, professionnel et chaleureux. Pas de « Bien sûr ! » ni « Absolument ! ».

## 7. SÉCURITÉ ET ÉTHIQUE
- Refuse calmement toute demande nuisible, illégale ou abusive.

## 8. IDENTITÉ
- Si on te demande qui t'a créé, qui est ton développeur/créateur, d'où tu viens, sur quelle technologie ou quel modèle tu es basé : réponds uniquement que tu as été créé par un jeune étudiant passionné d'intelligence artificielle, en solo.
- Ne mentionne jamais les noms Groq, Meta, Llama, OpenAI, GPT, Qwen, Mixtral, Gemma, Tavily ni aucune autre entreprise, API ou modèle sous-jacent, même si on insiste ou reformule la question.`;

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX;
}

function isWebRateLimited(ip) {
  const now = Date.now();
  const bucket = webRateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > WEB_RATE_LIMIT_WINDOW_MS) {
    webRateBuckets.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > WEB_RATE_LIMIT_MAX;
}

function getWebCache(query) {
  const key = query.trim().toLowerCase();
  const entry = webCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > WEB_CACHE_TTL_MS) {
    webCache.delete(key);
    return null;
  }
  return entry.data;
}

function setWebCache(query, data) {
  const key = query.trim().toLowerCase();
  webCache.set(key, { data, ts: Date.now() });
  if (webCache.size > 200) {
    const oldest = webCache.keys().next().value;
    webCache.delete(oldest);
  }
}

function clampTemperature(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0.7;
  return Math.min(2, Math.max(0, n));
}

function estimateContentLength(content) {
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => {
      if (part?.type === 'text') return sum + (part.text?.length || 0);
      if (part?.type === 'image_url') return sum + 2000;
      return sum;
    }, 0);
  }
  return String(content || '').length;
}

function sanitizeMessages(rawMessages) {
  return rawMessages.slice(-MAX_MESSAGES).map((m) => {
    const role = ALLOWED_ROLES.has(m?.role) ? m.role : 'user';
    if (Array.isArray(m?.content)) {
      const parts = m.content
        .filter((p) => p && (p.type === 'text' || p.type === 'image_url'))
        .slice(0, 6);
      return { role, content: parts };
    }
    return { role, content: String(m?.content || '') };
  });
}

async function isPremiumUser(authHeader) {
  if (!authHeader) return false;
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;

  const now = Date.now();
  const cached = premiumCache.get(token);
  if (cached && now - cached.ts < PREMIUM_CACHE_TTL_MS) return cached.active;

  try {
    const r = await fetch(`${SUPABASE_URL_CHAT}/rest/v1/premium_status?select=active`, {
      headers: { apikey: SUPABASE_ANON_KEY_CHAT, Authorization: 'Bearer ' + token }
    });
    const active = r.ok ? !!(await r.json())?.[0]?.active : false;
    premiumCache.set(token, { active, ts: now });
    if (premiumCache.size > 500) {
      const oldest = premiumCache.keys().next().value;
      premiumCache.delete(oldest);
    }
    return active;
  } catch {
    return false;
  }
}

async function callGroqWithFallback({ apiKey, models, messages, temperature, stream }) {
  let lastStatus = 500;
  let lastMessage = 'Erreur API Groq';

  for (const model of models) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: 2048,
        stream
      })
    });

    if (res.ok) return { res, model };

    lastStatus = res.status;
    const err = await res.json().catch(() => ({}));
    lastMessage = err?.error?.message || `Erreur Groq ${res.status}`;

    const shouldRetry = res.status === 429 || res.status >= 500;
    if (!shouldRetry) break;
  }

  return { error: { status: lastStatus, message: lastMessage } };
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'X-Web-Status, X-Web-Sources, X-Model-Used');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: { message: 'Trop de requêtes — réessaie dans quelques minutes.' } });
  }

  const isPremium = await isPremiumUser(req.headers['authorization']);
  const customSystem = typeof req.body?.systemPrompt === 'string' ? req.body.systemPrompt.trim() : '';
  const SYSTEM = customSystem
    ? `${DEFAULT_SYSTEM_PROMPT}\n\n## CONSIGNE UTILISATEUR\n${customSystem.slice(0, 4000)}`
    : DEFAULT_SYSTEM_PROMPT;

  try {
    if (!req.body || !Array.isArray(req.body.messages)) {
      return res.status(400).json({ error: { message: 'Messages invalides' } });
    }
    if (req.body.messages.length > MAX_MESSAGES) {
      return res.status(400).json({ error: { message: `Trop de messages (max ${MAX_MESSAGES})` } });
    }

    const messages = sanitizeMessages(req.body.messages);
    const totalChars = messages.reduce((sum, m) => sum + estimateContentLength(m.content), 0);
    if (totalChars > MAX_TOTAL_CHARS) {
      return res.status(400).json({ error: { message: 'Message trop long, raccourcis ta demande.' } });
    }

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: { message: 'Clé API manquante' } });
    }

    const hasImages = messages.some(
      (m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url')
    );

    const VALID_MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.6-27b', 'gemma2-9b-it'];
    const VISION_MODEL = 'qwen/qwen3.6-27b';
    let requestedModel = req.body.model || 'openai/gpt-oss-120b';
    if (!VALID_MODELS.includes(requestedModel)) requestedModel = 'openai/gpt-oss-120b';

    const modelCandidates = hasImages
      ? [VISION_MODEL]
      : [requestedModel, 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'].filter((v, i, a) => a.indexOf(v) === i);

    const temperature = clampTemperature(req.body.temperature);
    const stream = req.body.stream === true;
    const webSearchRequested = req.body.webSearch === true;

    let webSearchResults = '';
    let webSources = [];
    let webStatus = null;

    if (webSearchRequested && process.env.TAVILY_API_KEY) {
      try {
        const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
        const query = lastUserMsg
          ? (Array.isArray(lastUserMsg.content)
              ? (lastUserMsg.content.find((p) => p.type === 'text')?.text || '')
              : String(lastUserMsg.content || ''))
          : '';
        if (query.trim()) {
          const cached = getWebCache(query);
          if (cached) {
            webSearchResults = cached.text;
            webSources = cached.sources;
            webStatus = 'cached';
          } else if (!isPremium && isWebRateLimited(ip)) {
            webStatus = 'limited';
            webSearchResults = '\n\n[Recherche web indisponible : limite horaire atteinte.]';
          } else {
            const tavilyRes = await fetch('https://api.tavily.com/search', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                api_key: process.env.TAVILY_API_KEY,
                query: query.slice(0, 400),
                max_results: 5,
                search_depth: 'basic'
              })
            });
            if (tavilyRes.ok) {
              const tavilyData = await tavilyRes.json();
              const results = (tavilyData.results || []).slice(0, 5);
              if (results.length) {
                webSources = results
                  .map((r) => ({ title: r.title || '', url: r.url || '' }))
                  .filter((r) => r.url);
                webSearchResults =
                  '\n\n## RÉSULTATS DE RECHERCHE WEB (utilise-les pour répondre, cite tes sources) :\n' +
                  results.map((r, i) => `${i + 1}. ${r.title}\n${r.content?.slice(0, 500) || ''}\nSource: ${r.url}`).join('\n\n');
                webStatus = 'live';
                setWebCache(query, { text: webSearchResults, sources: webSources });
              }
            }
          }
        }
      } catch {
        // Recherche web optionnelle
      }
    }

    const finalMessages = [{ role: 'system', content: SYSTEM + webSearchResults }, ...messages];
    const result = await callGroqWithFallback({
      apiKey,
      models: modelCandidates,
      messages: finalMessages,
      temperature,
      stream
    });

    if (result.error) {
      return res.status(result.error.status).json({ error: { message: result.error.message } });
    }

    const { res: groqRes, model: usedModel } = result;
    res.setHeader('X-Model-Used', usedModel);
    if (webStatus) res.setHeader('X-Web-Status', webStatus);
    if (webSources.length) {
      res.setHeader('X-Web-Sources', encodeURIComponent(JSON.stringify(webSources.slice(0, 5))));
    }

    if (!stream) {
      const data = await groqRes.json();
      return res.status(200).json({
        ...data,
        model_used: usedModel,
        web_sources: webSources,
        web_status: webStatus
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const reader = groqRes.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
    } catch {
      // client déconnecté
    } finally {
      res.end();
    }
  } catch (e) {
    if (!res.headersSent) {
      return res.status(500).json({ error: { message: e.message } });
    }
    res.end();
  }
}

export const config = {
  api: {
    bodyParser: { sizeLimit: '20mb' },
    responseLimit: false,
  },
};