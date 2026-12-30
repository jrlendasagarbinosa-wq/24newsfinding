import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'src/data');
const OUT_DIR = path.join(ROOT, 'public/crawl-data');
const STATUS_FILE = path.join(OUT_DIR, 'status.json');
const REPORTS_FILE = path.join(OUT_DIR, 'reports.json');

const FETCH_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1_000_000;
const AUTO_CRAWL_INTERVAL_MS = 30 * 60 * 1000;

const sources = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sources.json'), 'utf8'));
const districts = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'districts.json'), 'utf8'));
const upazilas = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'upazilas.json'), 'utf8'));

const ALLOWED_DOMAINS = new Set();
for (const s of sources) {
  const clean = s.domain.toLowerCase().replace(/^www\./, '');
  ALLOWED_DOMAINS.add(clean);
  ALLOWED_DOMAINS.add(`www.${clean}`);
  if (s.rssUrl) {
    try {
      ALLOWED_DOMAINS.add(new URL(s.rssUrl).hostname.toLowerCase());
    } catch {
      // ignore invalid static rss url
    }
  }
}

const districtById = new Map(districts.map((d) => [d.id, d]));

const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
const toBnNum = (val) => String(val).replace(/\d/g, (d) => BN_DIGITS[Number(d)] ?? d);
const BN_MONTHS = [
  'জানুয়ারি', 'ফেব্রুয়ারি', 'মার্চ', 'এপ্রিল', 'মে', 'জুন',
  'জুলাই', 'আগস্ট', 'সেপ্টেম্বর', 'অক্টোবর', 'নভেম্বর', 'ডিসেম্বর',
];

const getDhakaTodayIso = () =>
  new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);

const isoToDhakaDate = (raw) => {
  if (!raw) return getDhakaTodayIso();
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return getDhakaTodayIso();
  return new Date(d.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
};

const isoToBnLabel = (isoDate) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return `${toBnNum(d)} ${BN_MONTHS[m - 1] ?? ''}`;
};

const isoToDayIndex = (isoDate) => {
  if (isoDate.startsWith('2026-11-')) return Math.max(1, Math.min(30, Number(isoDate.slice(8, 10))));
  if (isoDate.startsWith('2026-12-')) return Math.max(31, Math.min(59, 30 + Number(isoDate.slice(8, 10))));
  return 59;
};

function isAllowedPublicUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' ||
      host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.endsWith('.local') || host.endsWith('.internal')
    ) return false;
    return ALLOWED_DOMAINS.has(host) || ALLOWED_DOMAINS.has(host.replace(/^www\./, ''));
  } catch {
    return false;
  }
}

function decodeEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => {
      const c = Number(n);
      return Number.isFinite(c) && c > 0 && c < 0x10ffff ? String.fromCodePoint(c) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const c = parseInt(h, 16);
      return Number.isFinite(c) && c > 0 && c < 0x10ffff ? String.fromCodePoint(c) : '';
    });
}

const stripTags = (input) =>
  decodeEntities(
    input
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();

function sanitizeHttpUrl(candidate, base) {
  try {
    const resolved = new URL(candidate, base);
    return resolved.protocol === 'https:' || resolved.protocol === 'http:' ? resolved.toString() : null;
  } catch {
    return null;
  }
}

const CATEGORY_RULES = [
  { cat: 'fatality', sev: 4, re: /হত্যা|খুন|নিহত|মরদেহ|লাশ উদ্ধার|গুলিবিদ্ধ|গণপিটুনিতে মৃত্যু|মৃত্যুদণ্ড|murder|killed|shot dead|dead body|homicide|fatal/i },
  { cat: 'arson', sev: 3, re: /অগ্নিসংযোগ|বাসে আগুন|ট্রাকে আগুন|গাড়িতে আগুন|গাড়িতে আগুন|বাড়িতে আগুন|বাড়িতে আগুন|কার্যালয়ে আগুন|পেট্রলবোমা|পেট্রোলবোমা|দগ্ধ|আগুন দিয়েছে|arson|petrol bomb|torched|set on fire|molotov/i },
  { cat: 'cocktail', sev: 3, re: /ককটেল|হাতবোমা|বোমা বিস্ফোরণ|বোমা উদ্ধার|বিস্ফোরণ|বিস্ফোরক|গ্রেনেড|cocktail|crude bomb|blast|explosion|explosive|grenade/i },
  { cat: 'clash', sev: 2, re: /সংঘর্ষ|হামলা|ভাঙচুর|অবরোধ|হরতাল|মশাল মিছিল|ছিনতাই|ডাকাতি|চাঁদাবাজি|অপহরণ|ধর্ষণ|যৌন নির্যাতন|চুরি|মারধর|দাঙ্গা|ধাঁওয়া|ধাওয়া|গুলি|অস্ত্রসহ|সন্ত্রাসী|clash|attack|vandalism|blockade|robbery|mugging|snatching|extortion|kidnap|abduct|rape|assault|theft|protest|violence/i },
  { cat: 'arrest', sev: 1, re: /গ্রেপ্তার|গ্রেফতার|আটক|যৌথ অভিযান|মামলা দায়ের|মামলা|অভিযান|ইয়াবা|ফেনসিডিল|গাঁজা|মাদক|অস্ত্র উদ্ধার|র‍্যাব|পুলিশের অভিযান|বিজিবি|arrest|detained|raid|seized|narcotics|yaba|arms recovered|filed case|police operation/i },
];

function classifyHeadline(text) {
  const hits = CATEGORY_RULES.filter((r) => r.re.test(text));
  if (hits.length === 0) return { matched: false, categories: [], primaryCategory: 'clash', severity: 1 };
  hits.sort((a, b) => b.sev - a.sev);
  return { matched: true, categories: hits.map((h) => h.cat), primaryCategory: hits[0].cat, severity: hits[0].sev };
}

function geolocateText(text, sourceName) {
  const lower = text.toLowerCase();
  for (const d of districts) {
    if (text.includes(d.name) || lower.includes(d.nameEn.toLowerCase())) {
      const up = upazilas.find(
        (u) => u.districtId === d.id && u.name.length >= 3 && !u.name.includes('সদর') &&
          (text.includes(u.name) || lower.includes(u.nameEn.toLowerCase()))
      );
      return { district: d, location: up ? up.name : d.name, lat: up ? up.lat : d.lat, lng: up ? up.lng : d.lng };
    }
  }
  for (const u of upazilas) {
    if (u.name.length >= 4 && !u.name.includes('সদর') && text.includes(u.name)) {
      const d = districtById.get(u.districtId);
      if (d) return { district: d, location: u.name, lat: u.lat, lng: u.lng };
    }
  }
  const srcMatch = districts.find(
    (d) => sourceName.includes(d.name) || sourceName.toLowerCase().includes(d.nameEn.toLowerCase())
  );
  if (srcMatch) return { district: srcMatch, location: srcMatch.name, lat: srcMatch.lat, lng: srcMatch.lng };
  const dhaka = districtById.get('dhaka');
  return dhaka ? { district: dhaka, location: 'ঢাকা (জাতীয় প্রতিবেদন)', lat: dhaka.lat, lng: dhaka.lng } : null;
}

async function fetchWithLimits(url) {
  if (!isAllowedPublicUrl(url)) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BangladeshCrimeMapBot/1.0)',
        Accept: 'application/rss+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8',
      },
    });
    if (!res.ok || (res.url && !isAllowedPublicUrl(res.url))) return null;
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function parseRssOrAtom(xml, baseUrl) {
  const stories = [];
  const items = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) ?? [];
  for (const block of items.slice(0, 35)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ?? block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    const linkTag = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i) ?? block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const dateMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) ?? block.match(/<published[^>]*>([\s\S]*?)<\/published>/i) ?? block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
    const title = titleMatch ? stripTags(titleMatch[1]) : '';
    const link = linkTag ? sanitizeHttpUrl(stripTags(linkTag[1]), baseUrl) : null;
    if (title.length < 12 || title.length > 260 || !link) continue;
    stories.push({
      title,
      description: descMatch ? stripTags(descMatch[1]).slice(0, 360) : title,
      link,
      pubDate: dateMatch ? stripTags(dateMatch[1]) : undefined,
    });
  }
  return stories;
}

function parseHtmlHeadlines(html, baseUrl) {
  const stories = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null && stories.length < 45) {
    const href = m[1].trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    const text = stripTags(m[2]);
    if (text.length < 18 || text.length > 220) continue;
    const norm = text.toLowerCase();
    if (seen.has(norm)) continue;
    const fullUrl = sanitizeHttpUrl(href, baseUrl);
    if (!fullUrl) continue;
    seen.add(norm);
    stories.push({ title: text, description: text, link: fullUrl });
  }
  return stories;
}

const normalizeTitleKey = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 80);

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const startedAt = new Date().toISOString();

  let previousReports = [];
  try {
    if (fs.existsSync(REPORTS_FILE)) {
      const prev = JSON.parse(fs.readFileSync(REPORTS_FILE, 'utf8'));
      if (Array.isArray(prev?.reports)) previousReports = prev.reports;
    }
  } catch {
    previousReports = [];
  }

  const statuses = [];
  const newlyFound = [];
  const CONCURRENCY = 12;

  for (let i = 0; i < sources.length; i += CONCURRENCY) {
    const slice = sources.slice(i, i + CONCURRENCY);
    await Promise.allSettled(
      slice.map(async (source) => {
        const nowIso = new Date().toISOString();
        let mode = 'rss';
        let stories = [];
        if (source.rssUrl) {
          const xml = await fetchWithLimits(source.rssUrl);
          if (xml) stories = parseRssOrAtom(xml, source.url);
        }
        if (stories.length === 0) {
          mode = 'html';
          const html = await fetchWithLimits(source.url);
          if (html) {
            if (html.includes('<rss') || html.includes('<feed')) {
              stories = parseRssOrAtom(html, source.url);
              mode = 'rss';
            } else {
              stories = parseHtmlHeadlines(html, source.url);
            }
          }
        }
        if (stories.length === 0) {
          statuses.push({ id: source.id, nameBn: source.nameBn, domain: source.domain, type: source.type, status: 'error', lastCheckedAt: nowIso, itemsFound: 0, mode, error: 'Unreachable or blocked' });
          return;
        }
        let count = 0;
        for (const st of stories) {
          const fullText = `${st.title} ${st.description}`;
          const cls = classifyHeadline(fullText);
          if (!cls.matched) continue;
          const geo = geolocateText(fullText, source.nameBn);
          if (!geo) continue;
          const isoDate = isoToDhakaDate(st.pubDate);
          const dayIndex = isoToDayIndex(isoDate);
          newlyFound.push({
            id: `crawl-${source.id}-${normalizeTitleKey(st.title).replace(/\s+/g, '-')}`.slice(0, 120),
            districtId: geo.district.id,
            district: geo.district.name,
            districtEn: geo.district.nameEn,
            division: geo.district.division,
            location: geo.location,
            lat: geo.lat,
            lng: geo.lng,
            dateLabel: isoToBnLabel(isoDate),
            isoDate,
            startDayIndex: dayIndex,
            endDayIndex: dayIndex,
            categories: cls.categories,
            primaryCategory: cls.primaryCategory,
            severity: cls.severity,
            summary: st.title,
            details: `${st.description} — সূত্র: ${source.nameBn} (${source.domain})`,
            origin: 'crawled',
            sourceName: source.nameBn,
            sourceDomain: source.domain,
            sourceUrl: st.link,
            crawledAt: nowIso,
          });
          count += 1;
        }
        statuses.push({ id: source.id, nameBn: source.nameBn, domain: source.domain, type: source.type, status: count > 0 ? 'ok' : 'empty', lastCheckedAt: nowIso, itemsFound: count, mode });
      })
    );
  }

  const seenKeys = new Set();
  const merged = [];
  for (const r of [...newlyFound, ...previousReports]) {
    const key = `${r.isoDate}:${normalizeTitleKey(r.summary || '')}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push(r);
  }
  merged.sort((a, b) => (b.isoDate || '').localeCompare(a.isoDate || '') || (b.crawledAt || '').localeCompare(a.crawledAt || ''));
  const finalReports = merged.slice(0, 400);

  const okCount = statuses.filter((s) => s.status === 'ok').length;
  const emptyCount = statuses.filter((s) => s.status === 'empty').length;
  const errorCount = statuses.filter((s) => s.status === 'error').length;
  const datesMap = new Map();
  for (const r of finalReports) {
    datesMap.set(r.isoDate, (datesMap.get(r.isoDate) ?? 0) + 1);
  }

  const statusPayload = {
    isCrawling: false,
    lastCrawlStartedAt: startedAt,
    lastCrawlFinishedAt: new Date().toISOString(),
    lastCrawlNewItems: newlyFound.length,
    totalSources: sources.length,
    checkedCount: okCount + emptyCount + errorCount,
    okCount,
    emptyCount,
    errorCount,
    totalCrawledReports: finalReports.length,
    autoIntervalMs: AUTO_CRAWL_INTERVAL_MS,
    todayIso: getDhakaTodayIso(),
    availableDates: [...datesMap.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([isoDate, count]) => ({ isoDate, count })),
    sources: statuses,
  };

  fs.writeFileSync(REPORTS_FILE, JSON.stringify({ date: null, count: finalReports.length, reports: finalReports }));
  fs.writeFileSync(STATUS_FILE, JSON.stringify(statusPayload));
  console.log(`Static crawl complete: ${okCount} ok / ${sources.length} sources, ${finalReports.length} reports`);
}

void main();
