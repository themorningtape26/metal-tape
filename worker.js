/* =========================================================================
   THE METAL TAPE — CLOUDFLARE WORKER  v5
   RSS aggregation (17 sources) + Anthropic proxy + Ticketmaster Discovery API

   ENV VARS (Cloudflare Dashboard → Worker → Settings → Variables):
   - ANTHROPIC_API_KEY
   - TICKETMASTER_API_KEY
   ========================================================================= */
export default {
  async fetch(request, env) {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

    const url = new URL(request.url);
    const path = url.pathname;

    try {

      // ── POST /api/brief — Claude AI search ──
      if (path === '/api/brief' && request.method === 'POST') {
        const body = await request.json();
        return requestClaude(env, corsHeaders, {
            model: 'claude-haiku-5-5', max_tokens: 2048,
            output_config: { effort: 'low' },
            messages: body.messages,
            system: body.system || 'You are a metal music expert. Be direct, knowledgeable, and concise.',
        });
      }

      // ── POST /api/summarize — article fetch + Claude summary ──
      if (path === '/api/summarize' && request.method === 'POST') {
        const body = await request.json();
        const { articleUrl, band, genre, headline, source } = body;
        if (!articleUrl || articleUrl === '#') {
          return new Response(JSON.stringify({ error: 'No article URL' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        let articleText = '';
        try {
          const r = await fetch(articleUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TheMetalTape/1.0)', 'Accept': 'text/html' },
            cf: { cacheTtl: 3600, cacheEverything: true },
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) articleText = extractArticleText(await r.text());
        } catch (_) {}
        const prompt = articleText && articleText.length > 100
          ? `Summarize this metal news article in 2-3 sentences. Be direct and specific. Lead with the most important fact. No preamble.\n\nBand: ${band}\nGenre: ${genre}\nSource: ${source}\nHeadline: ${headline}\n\nArticle:\n${articleText.slice(0, 2000)}`
          : `Summarize this metal news story in 2-3 sentences based on the headline. Be direct and specific. No preamble.\n\nBand: ${band}\nGenre: ${genre}\nSource: ${source}\nHeadline: ${headline}`;
        return requestClaude(env, corsHeaders, {
            model: 'claude-haiku-5-5', max_tokens: 1024,
            output_config: { effort: 'low' },
            messages: [{ role: 'user', content: prompt }],
            system: 'You are a metal music expert. Be direct and concise. 2-3 sentences max. Never say you lack access to the article.',
        });
      }

      // ── GET /api/tickets — Ticketmaster Discovery API proxy ──
      // Query params:
      //   keyword   = band name or search term
      //   city      = optional city
      //   postalCode = optional zip
      //   radius    = miles (default 50)
      //   size      = results per page (default 20, max 200)
      if (path === '/api/tickets') {
        if (!env.TICKETMASTER_API_KEY) {
          return new Response(JSON.stringify({ error: 'Ticketmaster API key not configured' }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const keyword = url.searchParams.get('keyword') || '';
        const city = url.searchParams.get('city') || '';
        const postalCode = url.searchParams.get('postalCode') || '';
        const radius = url.searchParams.get('radius') || '50';
        const size = url.searchParams.get('size') || '20';
        const startDateTime = url.searchParams.get('startDateTime') || '';
        const endDateTime = url.searchParams.get('endDateTime') || '';

        if (!keyword.trim()) {
          return new Response(JSON.stringify({ events: [], total: 0 }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        // Build Ticketmaster Discovery API URL
        // Filter to Music classification (segmentId K8vZ917Gku7 = Music)
        const params = new URLSearchParams({
          apikey: env.TICKETMASTER_API_KEY,
          keyword: keyword,
          classificationName: 'music',
          size: size,
          sort: 'date,asc',
          countryCode: 'US',
        });

        // Location filter: prefer postalCode + radius (more flexible for metro areas)
        // If only city provided, use city. Never use both — they AND together and over-constrain.
        if (postalCode) {
          params.set('postalCode', postalCode);
          params.set('radius', radius);
          params.set('unit', 'miles');
        } else if (city) {
          params.set('city', city);
        }
        if (startDateTime) params.set('startDateTime', startDateTime);
        if (endDateTime) params.set('endDateTime', endDateTime);

        const tmUrl = `https://app.ticketmaster.com/discovery/v2/events.json?${params.toString()}`;

        try {
          const r = await fetch(tmUrl, {
            headers: { 'Accept': 'application/json' },
            cf: { cacheTtl: 1800, cacheEverything: true },
          });
          if (!r.ok) {
            const errText = await r.text();
            return new Response(JSON.stringify({ events: [], total: 0, error: `TM API ${r.status}: ${errText.slice(0,200)}` }), {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
          const data = await r.json();

          // Normalize the response — Ticketmaster nests deep
          const events = (data._embedded?.events || []).map(ev => {
            const venue = ev._embedded?.venues?.[0] || {};
            const attractions = ev._embedded?.attractions || [];
            const priceRange = ev.priceRanges?.[0];
            return {
              id: ev.id,
              name: ev.name,
              url: ev.url,
              datetime: ev.dates?.start?.dateTime || ev.dates?.start?.localDate,
              localDate: ev.dates?.start?.localDate,
              localTime: ev.dates?.start?.localTime,
              status: ev.dates?.status?.code || 'onsale',
              venue: {
                name: venue.name,
                city: venue.city?.name,
                state: venue.state?.stateCode || venue.state?.name,
                country: venue.country?.countryCode,
                postalCode: venue.postalCode,
                address: venue.address?.line1,
              },
              lineup: attractions.map(a => a.name),
              priceMin: priceRange?.min,
              priceMax: priceRange?.max,
              currency: priceRange?.currency,
              image: (ev.images || []).find(i => i.ratio === '16_9' && i.width > 500)?.url || ev.images?.[0]?.url,
              info: ev.info,
              pleaseNote: ev.pleaseNote,
            };
          });

          return new Response(JSON.stringify({
            events,
            total: data.page?.totalElements || events.length,
            page: data.page?.number || 0,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch(err) {
          return new Response(JSON.stringify({ events: [], total: 0, error: err.message }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      // ── GET /api/feed — RSS aggregation, 17 sources ──
      if (path === '/api/feed') {
        const cache = caches.default;
        const cacheKey = new Request(url.toString());
        const cached = await cache.match(cacheKey);
        if (cached) return new Response(cached.body, { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

        const SOURCES = [
          { name: 'BLABBERMOUTH',       url: 'https://blabbermouth.net/feed/',                        tier: 'mainstream',  cap: 8    },
          { name: 'METAL INJECTION',    url: 'https://metalinjection.net/feed',                       tier: 'mainstream',  cap: null },
          { name: 'LOUDWIRE',           url: 'https://loudwire.com/feed/',                            tier: 'mainstream',  cap: null },
          { name: 'KERRANG',            url: 'https://www.kerrang.com/feed',                          tier: 'mainstream',  cap: null },
          { name: 'METAL HAMMER',       url: 'https://www.loudersound.com/feeds.xml?categories=metal-hammer', tier: 'mainstream', cap: null },
          { name: 'DECIBEL',            url: 'https://www.decibelmagazine.com/feed/',                 tier: 'mainstream',  cap: 10   },
          { name: 'LAMBGOAT',           url: 'https://lambgoat.com/news/rss',                         tier: 'underground', cap: null },
          { name: 'NO CLEAN SINGING',   url: 'https://www.nocleansinging.com/feed/',                  tier: 'underground', cap: null },
          { name: 'TECH DEATH METAL',   url: 'https://technicaldeathmetal.org/feed',                  tier: 'underground', cap: null },
          { name: 'DEATH METAL UG',     url: 'https://www.deathmetal.org/feed/',                      tier: 'underground', cap: null },
          { name: 'SLAM WORLDWIDE',     url: 'https://www.slamworldwide.com/feed/',                   tier: 'underground', cap: null },
          { name: 'THE CIRCLE PIT',     url: 'https://thecirclepit.com/feed/',                        tier: 'underground', cap: null },
          { name: 'THIS IS BLACK METAL', url: 'https://thisisblackmetal.com/feed/',                   tier: 'underground', cap: null },
          { name: 'TOILET OV HELL',     url: 'https://toiletovhell.com/feed/',                        tier: 'underground', cap: 10   },
          { name: 'INVISIBLE ORANGES',  url: 'https://invisibleoranges.com/feed/',                    tier: 'underground', cap: null },
          { name: 'YOUR LAST RITES',    url: 'https://yourlastrites.com/feed/',                       tier: 'underground', cap: null },
          { name: 'NOOB HEAVY',         url: 'https://noobheavy.com/feed/',                           tier: 'underground', cap: null },
        ];

        const allItems = [];
        await Promise.all(SOURCES.map(async (src) => {
          try {
            const r = await fetch(src.url, {
              headers: { 'User-Agent': 'TheMetalTape/1.0 RSS Reader' },
              cf: { cacheTtl: 1800, cacheEverything: true },
              signal: AbortSignal.timeout(8000),
            });
            if (!r.ok) return;
            const limit = src.cap !== null ? src.cap : 20;
            parseRSS(await r.text()).slice(0, limit).forEach(it => {
              const cleanTitle = decodeEntities(it.title || '');
              const band = extractBand(cleanTitle);
              const headline = cleanHeadline(cleanTitle, band);
              allItems.push({
                band, headline,
                cat:    categorize(cleanTitle, it.description),
                urgent: isUrgent(cleanTitle, it.description),
                genre:  detectGenre(cleanTitle, it.description, src.name),
                source: src.name, tier: src.tier,
                url: it.link || '#', pubDate: it.pubDate, time: relativeTime(it.pubDate),
              });
            });
          } catch (_) {}
        }));

        allItems.sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
        const seen = new Set();
        const stories = allItems.filter(s => {
          const key = (s.band + s.headline).toLowerCase().replace(/[^a-z0-9]/g,'').slice(0,60);
          if (seen.has(key)) return false; seen.add(key); return true;
        }).slice(0, 300).map((s, i) => ({ ...s, id: i + 1 }));

        const json = JSON.stringify({ stories, sources: SOURCES.length, total: stories.length, timestamp: new Date().toISOString() });
        const toCache = new Response(json, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' } });
        await cache.put(cacheKey, toCache.clone());
        return new Response(json, { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // ── HEALTH CHECK ──
      if (path === '/' || path === '/api/health') {
        return new Response(JSON.stringify({
          status: 'METAL TAPE WORKER ACTIVE',
          sources: 17,
          endpoints: ['/api/brief', '/api/summarize', '/api/tickets', '/api/feed', '/api/health'],
          ticketmaster: !!env.TICKETMASTER_API_KEY ? 'configured' : 'missing',
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      return new Response('Not found', { status: 404, headers: corsHeaders });

    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
  },
};

// ── ARTICLE TEXT EXTRACTION ──
function extractArticleText(html) {
  let c = html
    .replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'')
    .replace(/<nav[\s\S]*?<\/nav>/gi,'').replace(/<header[\s\S]*?<\/header>/gi,'')
    .replace(/<footer[\s\S]*?<\/footer>/gi,'').replace(/<aside[\s\S]*?<\/aside>/gi,'')
    .replace(/<form[\s\S]*?<\/form>/gi,'').replace(/<!--[\s\S]*?-->/g,'');
  const patterns = [/<article[^>]*>([\s\S]*?)<\/article>/i,/<div[^>]*class="[^"]*(?:article|post|content|entry|story|body)[^"]*"[^>]*>([\s\S]*?)<\/div>/i,/<main[^>]*>([\s\S]*?)<\/main>/i];
  let body = '';
  for (const p of patterns) { const m = c.match(p); if (m && m[1] && m[1].length > 200) { body = m[1]; break; } }
  if (!body) body = c;
  return decodeEntities(body.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim());
}

// ── HELPERS ──
function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"')
    .replace(/&#039;/g,"'").replace(/&#39;/g,"'").replace(/&apos;/g,"'")
    .replace(/&ndash;/g,'–').replace(/&mdash;/g,'—')
    .replace(/&#8216;/g,"'").replace(/&#8217;/g,"'").replace(/&#8220;/g,'"').replace(/&#8221;/g,'"')
    .replace(/&#8211;/g,'–').replace(/&#8212;/g,'—')
    .replace(/&#\d+;/g,'').replace(/&[a-z]+;/g,'').trim();
}
function parseRSS(xml) {
  const items=[]; const re=/<item[^>]*>([\s\S]*?)<\/item>/g; let m;
  while((m=re.exec(xml))!==null) items.push({ title:decodeEntities(getTag(m[1],'title')), link:getTag(m[1],'link'), description:stripHtml(decodeEntities(getTag(m[1],'description')||'')), pubDate:getTag(m[1],'pubDate')||getTag(m[1],'dc:date')||'' });
  return items;
}
function getTag(xml,tag) { const m=xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`,'i')); return m?m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').trim():''; }
function stripHtml(s) { return s.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim(); }
function extractBand(title='') {
  if(!title) return 'UNKNOWN';
  let m=title.match(/^([^:]{2,40}):/); if(m) return m[1].trim().toUpperCase();
  m=title.match(/^([^—–]{2,40})[—–]/); if(m) return m[1].trim().toUpperCase();
  m=title.match(/^(.{2,40?})\s+(?:announces?|drops?|releases?|reveals?|confirms?|signs?|shares?|streams?|premieres?|returns?|unleashes?|unveils?|launches?|debuts?|teases?|posts?|offers?|covers?|talks?|says?|calls?|hits?|plays?|joins?|leaves?|parts?|kicks?|fires?|quits?)\b/i); if(m) return m[1].trim().toUpperCase();
  m=title.match(/^(.{2,30}?)'s\s/i); if(m) return m[1].trim().toUpperCase();
  return title.split(/\s+/).slice(0,3).join(' ').toUpperCase();
}
function cleanHeadline(title='',band='') {
  let h=title;
  if(band&&h.toUpperCase().startsWith(band)) h=h.slice(band.length).replace(/^[\s:—–-]+/,'');
  h=h.replace(/^['"]+/,'').trim();
  return h.length>120?h.slice(0,117)+'...':h;
}
function categorize(title='',desc='') {
  const t=(title+' '+desc).toLowerCase();
  if(/festival|hellfest|download fest|wacken|summer slaughter|knotfest|riot fest|bloodstock|maryland deathfest|welcome to rockville|sonic temple|aftershock/.test(t)) return 'FEST';
  if(/\btour\b|touring|on the road|\bdates\b|live show|headline|support slot|opens for|co-headline/.test(t)) return 'TOUR';
  if(/\balbum\b|\bsingle\b|music video|\bEP\b|\bLP\b|new song|stream now|out now|release date|premieres?|drops?|listen|debut|demo|\bsplit\b|reissue|cover song|lyric video/.test(t)) return 'RELEASE';
  return 'NEWS';
}
function isUrgent(title='',desc='') {
  return /breaking|exclusive|just announced|reunion|grammy|dies|passed away|dead at|drops today|out now|surprise|leaked|fired|quits|leaves band/.test((title+' '+desc).toLowerCase());
}
function detectGenre(title='',desc='',source='') {
  const t=(title+' '+desc).toLowerCase();
  if(/deathcore|whitechapel|lorna shore|despised icon|chelsea grin|carnifex|oceano|infant annihilator|brand of sacrifice|angelmaker|enterprise earth|shadow of intent/.test(t)) return 'deathcore';
  if(/tech.?death|technical death|archspire|beyond creation|obscura|inferi|xenosis|allegaeon|wormed|gorguts/.test(t)) return 'tech death';
  if(/\bslam\b|devourment|disentomb|defeated sanity|kraanium|ingested|cerebral rot|abominable putridity|katalepsy|vulvodynia|acranius|pathology/.test(t)) return 'slam';
  if(/grindcore|powerviolence|pig destroyer|nails|full of hell|napalm death|carcass/.test(t)) return 'grindcore';
  if(/metalcore|trivium|architects|spiritbox|bmth|bring me the horizon|wage war|currents|silent planet|polaris|august burns red/.test(t)) return 'metalcore';
  if(/blackened death|behemoth|watain|dissection|necrophobic/.test(t)) return 'blackened death';
  if(/black metal|mayhem|darkthrone|emperor|burzum|gorgoroth|immortal|marduk|taake|wolves in the throne room/.test(t)) return 'black metal';
  if(/hardcore|knocked loose|turnstile|code orange|converge|counterparts|hatebreed/.test(t)) return 'hardcore';
  if(/progressive metal|prog metal|djent|meshuggah|tool|periphery|animals as leaders|born of osiris|erra|polyphia/.test(t)) return 'progressive metal';
  if(/melodic death|melodeath|at the gates|dark tranquillity|in flames|arch enemy/.test(t)) return 'melodic death';
  if(/death metal|cannibal corpse|morbid angel|obituary|gojira|gatecreeper|necrot|tomb mold|blood incantation/.test(t)) return 'death metal';
  if(/thrash|metallica|slayer|megadeth|anthrax|municipal waste|power trip|exodus|kreator|sodom/.test(t)) return 'thrash';
  if(/doom|sludge|electric wizard|eyehategod|pallbearer|bell witch|candlemass/.test(t)) return 'doom';
  if(source==='TECH DEATH METAL') return 'tech death';
  if(source==='DEATH METAL UG') return 'death metal';
  if(source==='SLAM WORLDWIDE') return 'slam';
  if(source==='THE CIRCLE PIT') return 'deathcore';
  if(source==='THIS IS BLACK METAL') return 'black metal';
  if(source==='YOUR LAST RITES') return 'death metal';
  if(source==='NOOB HEAVY'||source==='TOILET OV HELL'||source==='INVISIBLE ORANGES') return 'extreme metal';
  if(source==='DECIBEL') return 'metal';
  if(source==='LAMBGOAT'||source==='NO CLEAN SINGING') return 'extreme metal';
  return 'metal';
}
function relativeTime(dateStr) {
  if(!dateStr) return '?';
  const d=new Date(dateStr); if(isNaN(d)) return '?';
  const diff=Date.now()-d.getTime(), mins=Math.floor(diff/60000), hours=Math.floor(diff/3600000), days=Math.floor(diff/86400000);
  if(mins<60) return Math.max(1,mins)+'M';
  if(hours<24) return hours+'H';
  if(days<30) return days+'D';
  return Math.floor(days/30)+'MO';
}


// Keep upstream failures explicit so the browser can leave its loading state.
async function requestClaude(env, corsHeaders, payload) {
  const respond = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
  const fail = (message, status) => respond({ error: { message } }, status);
  if (!env.ANTHROPIC_API_KEY) return fail('AI is not configured. Add ANTHROPIC_API_KEY to metal-tape-api.', 503);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const messages = {
        401: 'AI authentication failed. Replace ANTHROPIC_API_KEY on metal-tape-api.',
        403: 'The Anthropic key does not have permission for this request.',
        404: 'The configured AI model is unavailable for this account.',
        429: 'AI rate limit reached. Please try again shortly.',
        529: 'Claude is busy. Please try again shortly.',
      };
      return fail(messages[response.status] || 'The AI provider rejected the request. Check the Anthropic account and billing.', response.status);
    }
    const data = await response.json();
    if (data.error) return fail('The AI provider returned an error. Please try again.', 502);
    if (data.stop_reason === 'refusal') return fail('Claude declined this request. Try a different story or query.', 422);
    if (data.stop_reason === 'max_tokens') return fail('The AI response was cut short. Please try again.', 502);
    if (!Array.isArray(data.content) || !data.content.some(block => block.type === 'text' && block.text?.trim())) {
      return fail('Claude returned no summary text. Please try again.', 502);
    }
    return respond(data);
  } catch (error) {
    return error.name === 'TimeoutError' || error.name === 'AbortError'
      ? fail('Claude took too long to respond. Please try again.', 504)
      : fail('Could not reach Claude. Please try again.', 502);
  }
}
