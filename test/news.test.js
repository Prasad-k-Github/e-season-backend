const test = require('node:test');
const assert = require('node:assert/strict');
const news = require('../src/services/news');

const FEED = `<?xml version="1.0"?><rss><channel>
<item><title>Train services resume on coastal line - Daily Example</title><link>https://example.com/a</link><pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate><source url="https://example.com">Daily Example</source></item>
<item><title><![CDATA[Fares &amp; passes: what changes - News Two]]></title><link>https://example.com/b?x=1&amp;y=2</link><pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate></item>
<item><title>Bad link</title><link>javascript:alert(1)</link></item>
<item><link>https://example.com/no-title</link></item>
</channel></rss>`;

test('parseFeed: headline and source split, newest first, unsafe or incomplete items dropped', () => {
  const items = news.parseFeed(FEED);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Fares & passes: what changes');
  assert.equal(items[0].source, 'News Two');
  assert.equal(items[0].link, 'https://example.com/b?x=1&y=2');
  assert.equal(items[1].title, 'Train services resume on coastal line');
  assert.equal(items[1].source, 'Daily Example');
  assert.equal(items[1].publishedAt, '2026-11-30T08:00:00.000Z');
});

test('latest: caches, and falls back to the old list when the feed fails', async () => {
  news._test.reset();
  let calls = 0;
  news._test.setFetcher(async () => { calls++; return { ok: true, text: async () => FEED }; });
  assert.equal((await news.latest()).items.length, 2);
  await news.latest();
  assert.equal(calls, 1, 'second call uses the cache');

  news._test.reset();
  news._test.setFetcher(async () => { throw new Error('offline'); });
  assert.deepEqual((await news.latest()).items, []);
  news._test.setFetcher(async () => ({ ok: false, status: 503 }));
  assert.deepEqual((await news.latest()).items, [], 'never throws');
});
