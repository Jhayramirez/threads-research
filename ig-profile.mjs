// Public Instagram profile preview: follower/post counts from og: tags. No login, no Brave.
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

export function parseCount(s) {
  const m = String(s || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  return m ? Math.round(Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1)) : 0;
}

const decode = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&');

export function parseProfileHtml(html, status = 200) {
  if (status === 404) return { exists: false };
  const title = html.match(/<meta property="og:title" content="([^"]*)"/)?.[1];
  if (!title) return { exists: false };
  const name = decode(title).replace(/\s*\(@[^)]*\).*$/, '').trim();
  if (/login/i.test(name)) return { exists: null, error: 'login-wall' };
  const desc = decode(html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] || '');
  const [, followers, , posts] = desc.match(/^([\d.,]+[KMB]?) Followers, ([\d.,]+[KMB]?) Following, ([\d.,]+[KMB]?) Posts/i) || [];
  if (!followers) return { exists: null, error: 'no-og-counts' };
  return {
    exists: true,
    name,
    followers: followers || '',
    followers_num: parseCount(followers),
    posts_num: parseCount(posts),
  };
}

export async function lookupProfile(handle) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch(`https://www.instagram.com/${handle}/`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30000),
      });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return parseProfileHtml(await r.text(), r.status);
    } catch (e) {
      if (attempt === 4) return { exists: null, error: e.message };
      await new Promise(r => setTimeout(r, attempt * 15000));
    }
  }
}
