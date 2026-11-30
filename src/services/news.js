// Latest train news for the app's home screen. Reads a public RSS feed (Google News search by default,
// no key needed), keeps the answer for 30 minutes, and never fails the request: if the feed cannot be
// reached it serves the last good answer or an empty list.
const FEED_URL = () => process.env.NEWS_FEED_URL
  || 'https://news.google.com/rss/search?q=%22Sri+Lanka+Railways%22+OR+%22Sri+Lanka+train%22&hl=en-LK&gl=LK&ceid=LK:en';
const TTL_MS = 30 * 60 * 1000;
const MAX_ITEMS = 10;

let cache = { at: 0, items: [] };
let fetcher = (url, opts) => fetch(url, opts); // replaced in tests

function decode(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}
const pick = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decode(m[1]).trim() : null;
};

const attr = (block, re) => { const m = block.match(re); return m ? decode(m[1]).trim() : null; };
const isHttp = (u) => !!u && /^https?:\/\//i.test(u) && u.length <= 500;

/** The picture an RSS item carries, if any: media:content / media:thumbnail / an image enclosure / an <img> in the text. */
function feedImage(block) {
  const found = attr(block, /<media:(?:content|thumbnail)\b[^>]*\burl=["']([^"']+)["']/i)
    || attr(block, /<enclosure\b[^>]*\btype=["']image\/[^"']*["'][^>]*\burl=["']([^"']+)["']/i)
    || attr(block, /<enclosure\b[^>]*\burl=["']([^"']+)["'][^>]*\btype=["']image\//i)
    || attr(decode(block), /<img\b[^>]*\bsrc=["']([^"']+)["']/i);
  return isHttp(found) ? found : null;
}

/** RSS 2.0 text -> [{title, link, source, publishedAt}], newest first. Items without a title or an http(s) link are dropped. */
function parseFeed(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
    const block = m[0];
    let title = pick(block, 'title');
    const link = pick(block, 'link');
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    let source = pick(block, 'source');
    // Google News writes "Headline - Source"; show them separately.
    const dash = title.lastIndexOf(' - ');
    if (dash > 0) {
      const tail = title.slice(dash + 3);
      if (!source || source === tail) source = tail;
      title = title.slice(0, dash);
    }
    const when = Date.parse(pick(block, 'pubDate') || '');
    items.push({ title: title.slice(0, 200), link, source: source ? source.slice(0, 80) : null, image: feedImage(block),
      publishedAt: Number.isNaN(when) ? null : new Date(when).toISOString() });
  }
  return items.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '')).slice(0, MAX_ITEMS);
}

// Hosts we never fetch pages from (the feed is public, but be careful what the server is asked to open).
const privateHost = (h) => /^(localhost|.*\.local|.*\.internal)$/i.test(h) || /^[\d.]+$/.test(h) || h.includes(':');

/** For an item without a picture: open the article and read its og:image. Quietly gives up (null) on any problem. */
async function pageImage(link) {
  try {
    const u = new URL(link);
    if (privateHost(u.hostname)) return null;
    const res = await fetcher(link, { signal: AbortSignal.timeout(3000), headers: { 'user-agent': 'e-season/1.0' } });
    if (!res.ok) return null;
    const html = String(await res.text()).slice(0, 200000);
    const found = attr(html, /<meta\b[^>]*\bproperty=["']og:image["'][^>]*\bcontent=["']([^"']+)["']/i)
      || attr(html, /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bproperty=["']og:image["']/i);
    return isHttp(found) ? found : null;
  } catch { return null; }
}

async function withImages(items) {
  await Promise.all(items.slice(0, 6).map(async (it) => { if (!it.image) it.image = await pageImage(it.link); }));
  return items;
}

async function latest() {
  if (Date.now() - cache.at < TTL_MS) return { items: cache.items };
  try {
    const res = await fetcher(FEED_URL(), { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'e-season/1.0' } });
    if (!res.ok) throw new Error(`feed answered ${res.status}`);
    cache = { at: Date.now(), items: await withImages(parseFeed(await res.text())) };
  } catch (err) {
    console.warn('news feed unavailable:', err.message);
    cache = { at: Date.now() - TTL_MS + 60 * 1000, items: cache.items }; // retry in a minute, keep serving the old list
  }
  return { items: cache.items };
}

module.exports = { latest, parseFeed, _test: { setFetcher: (f) => { fetcher = f; }, reset: () => { cache = { at: 0, items: [] }; } } };
