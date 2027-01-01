// 英語ニュース（docs/eigo）用：毎朝、Guardianの記事5本を選び、和訳・単語の意味・小テストを先に作っておく。
// 記事の本文と訳は暗号化して docs/eigo/data/today.json に書く（鍵はGuardianのキー。アプリの設定に入れたキーでだけ読める）。
// このファイルはリポジトリには保存しない（.gitignore）。Pagesの公開物にだけ入り、翌日には別の日の分に置き換わる。
// 外部ライブラリは使わない（Node 22 の標準機能だけ）。
import fs from 'node:fs/promises';
import path from 'node:path';

const env = process.env;
const GKEY = (env.GUARDIAN_API_KEY || '').trim();
const AKEY = (env.EIGO_GEMINI_API_KEY || env.GEMINI_API_KEY || '').trim();
const OUT = path.resolve(import.meta.dirname, '..', 'docs', 'eigo', 'data', 'today.json');
const DICT = path.resolve(import.meta.dirname, '..', 'docs', 'eigo', 'dict.json'); // 単語の短い意味（記事の本文は入らない）。リポジトリに保存して使い回す
const COMMON = new Set(JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, '..', 'docs', 'eigo', 'common.json'), 'utf8').catch(() => '[]')));
let dict = JSON.parse(await fs.readFile(DICT, 'utf8').catch(() => '{}'));
const LIVE = env.EIGO_LIVE_URL || (env.GITHUB_REPOSITORY ? `https://${env.GITHUB_REPOSITORY.split('/')[0]}.github.io/${env.GITHUB_REPOSITORY.split('/')[1]}/eigo/data/today.json` : '');
const BUDGET_MS = Number(env.EIGO_BUDGET_MS || 16 * 60e3);
const START = Date.now();
const log = (...a) => console.log(new Date().toISOString(), '[eigo]', ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = (t = Date.now()) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);

/* ---------- 暗号化（アプリ側と同じ方式：PBKDF2 → AES-GCM） ---------- */
const b64 = u8 => Buffer.from(u8).toString('base64');
const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));
async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encrypt(obj, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deriveKey(pass, salt), new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, date: obj.date, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}
async function decrypt(box, pass) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, await deriveKey(pass, unb64(box.salt)), unb64(box.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* ---------- Guardian ---------- */
const GF = 'headline,trailText,byline,wordcount,body,thumbnail';
const NEWS_SEC = new Set(['world', 'us-news', 'uk-news', 'australia-news', 'business', 'technology', 'science', 'environment', 'politics', 'global-development', 'money', 'education', 'society', 'media']);
const SKIP_SEC = new Set(['commentisfree', 'crosswords', 'info', 'membership', 'theguardian', 'help', 'about', 'games']);
async function gget(p, params) {
  const u = new URL('https://content.guardianapis.com' + p);
  for (const [k, v] of Object.entries({ ...params, 'api-key': GKEY })) u.searchParams.set(k, v);
  const r = await fetch(u);
  if (!r.ok) throw new Error('Guardian HTTP ' + r.status);
  return (await r.json()).response || {};
}
const decode = s => String(s || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(pound|euro|hellip|mdash|ndash|lsquo|rsquo|ldquo|rdquo|eacute);/g, (_, n) => ({ pound: '£', euro: '€', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', eacute: 'é' }[n]))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const text = h => decode(String(h || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
export function parseBody(html) {
  const h = String(html || '').replace(/<(figure|aside|figcaption)\b[\s\S]*?<\/\1>/gi, ' ');
  const out = [];
  for (const m of h.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = text(m[1]);
    if (t.length < 2 || /^(Related:|Sign up|Explore more on these topics|Photograph:|Read more:)/i.test(t)) continue;
    out.push(t);
  }
  return out;
}
async function pickArticles() {
  const cands = [];
  try { const r = await gget('/international', { 'show-editors-picks': 'true', 'show-fields': GF, 'page-size': '20' }); cands.push(...(r.editorsPicks || []), ...(r.results || [])); }
  catch (e) { log('editors picks 取得失敗', e.message); }
  if (cands.length < 20) {
    const r = await gget('/search', { section: 'world|business|technology|science|environment|global-development|us-news|uk-news|australia-news', 'order-by': 'newest', 'page-size': '40', 'show-fields': GF, lang: 'en' });
    cands.push(...(r.results || []));
  }
  const picked = [], seen = new Set(), per = {};
  const pick = loose => {
    for (const c of cands) {
      if (picked.length >= 5) break;
      if (seen.has(c.id) || (c.type && c.type !== 'article') || SKIP_SEC.has(c.sectionId)) continue;
      const f = c.fields || {}, wc = +f.wordcount || 0;
      if (!loose && (wc < 250 || wc > 2200 || (per[c.sectionId] || 0) >= 2 || !NEWS_SEC.has(c.sectionId))) continue; // まずは主要ニュースの欄から
      const paras = parseBody(f.body);
      if (paras.length < 3) continue;
      seen.add(c.id); per[c.sectionId] = (per[c.sectionId] || 0) + 1;
      picked.push({ id: c.id, title: f.headline || c.webTitle, sec: c.sectionId, secName: c.sectionName, url: c.webUrl, by: f.byline || '', date: c.webPublicationDate, wc: wc || paras.join(' ').split(/\s+/).length, trail: text(f.trailText), thumb: f.thumbnail || '', paras });
    }
  };
  pick(false); if (picked.length < 5) pick(true);
  return picked;
}

/* ---------- 好きな分野を1本（docs/eigo/fav.json の分野を日替わりで。アプリと同じ回し方） ---------- */
async function favSections() {
  try { const j = JSON.parse(await fs.readFile(new URL('../docs/eigo/fav.json', import.meta.url), 'utf8')); return Array.isArray(j.sections) ? j.sections : []; } catch { return []; }
}
const dayNum = d => Math.floor(Date.parse(d + 'T00:00:00Z') / 864e5);
async function pickFav(d, exclude) {
  const l = await favSections(); if (!l.length) return null;
  const want = l[dayNum(d) % l.length];
  for (const sec of [want, ...l.filter(x => x !== want)]) {
    let r; try { r = await gget('/search', { section: sec, 'order-by': 'newest', 'page-size': '15', 'show-fields': GF, lang: 'en' }); } catch (e) { log('分野の記事を取れない', sec, e.message); continue; }
    for (const c of r.results || []) {
      if (exclude.includes(c.id) || (c.type && c.type !== 'article')) continue;
      const f = c.fields || {}, wc = +f.wordcount || 0;
      if (wc < 250 || wc > 2200) continue;
      const paras = parseBody(f.body); if (paras.length < 3) continue;
      return { id: c.id, title: f.headline || c.webTitle, sec: c.sectionId, secName: c.sectionName, url: c.webUrl, by: f.byline || '', date: c.webPublicationDate, wc: wc || paras.join(' ').split(/\s+/).length, trail: text(f.trailText), thumb: f.thumbnail || '', paras, fav: sec };
    }
  }
  return null;
}

/* ---------- Gemini（アプリと同じ問い方。ここではFlashを優先） ---------- */
const GM = 'https://generativelanguage.googleapis.com/v1beta';
let modelList = null;
async function models() {
  if (modelList) return modelList;
  const r = await fetch(GM + '/models?pageSize=200', { headers: { 'x-goog-api-key': AKEY } });
  if (!r.ok) throw new Error('Gemini models HTTP ' + r.status);
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1]) || 0;
  const score = n => ver(n) * 10 + (/lite/.test(n) ? 0 : 4) - (/preview/.test(n) ? 3 : 0) - (/-\d{3}$|-\d\d-\d{4}$/.test(n) ? 1 : 0);
  modelList = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''))
    .filter(n => /^gemini-\d/.test(n) && /flash/.test(n) && !/(image|tts|audio|live|thinking|embed|exp|computer|robotics|native|8b)/.test(n))
    .sort((a, b) => score(b) - score(a)).slice(0, 5);
  log('使うモデル:', modelList.join(' → '));
  return modelList;
}
function parseJSON(t) {
  t = String(t || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch { const a = t.indexOf('{'), b = t.lastIndexOf('}'); return JSON.parse(t.slice(a, b + 1)); }
}
class Busy extends Error {}
async function ai(prompt, maxTokens = 16384, pref = '') {
  let last, ms = await models();
  if (pref === 'lite') ms = [...ms.filter(m => /lite/.test(m)), ...ms.filter(m => !/lite/.test(m))];
  for (const m of ms) {
    for (const think of [true, false]) {
      const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, responseMimeType: 'application/json', maxOutputTokens: maxTokens, ...(think ? { thinkingConfig: { thinkingBudget: 0 } } : {}) } };
      let r;
      try { r = await fetch(`${GM}/models/${m}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': AKEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(150e3) }); }
      catch (e) { last = new Error(m + ' 応答なし（' + e.name + '）'); break; } // 遅すぎるモデルは飛ばして次へ
      if (r.ok) {
        const j = await r.json();
        const t = (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        try { return parseJSON(t); } catch { last = new Error('JSONを読めない'); break; }
      }
      const txt = await r.text();
      if (r.status === 400 && think) continue; // 考える設定が合わないモデルもあるので、外してもう一度
      last = r.status === 429 ? new Busy('429') : new Error('Gemini HTTP ' + r.status + ' ' + txt.slice(0, 150));
      break;
    }
  }
  throw last || new Error('Gemini 失敗');
}
const numbered = a => a.paras.map((p, i) => `[${i + 1}] ${p}`).join('\n\n');
async function aiTranslate(a) {
  const j = await ai(`You are helping a Japanese university student learn English by reading a news article.
Translate each numbered paragraph into natural, accurate Japanese (plain written style, だ・である調).
Return JSON only: {"t": ["…", "…"]} with exactly ${a.paras.length} strings, one per paragraph, in the same order. Do not merge, split or skip paragraphs.

${numbered(a)}`);
  const t = Array.isArray(j.t) ? j.t.map(String) : [];
  while (t.length < a.paras.length) t.push('（この段落の訳は作れませんでした）');
  return t.slice(0, a.paras.length);
}
async function aiStudy(a) {
  const j = await ai(`You are an English teacher for a Japanese university student (intermediate, about TOEIC 600-750) who reads this news article to learn English.

Title: ${a.title}

${numbered(a)}

Return JSON only, in this shape:
{"vocab":[{"w":"word or phrase exactly as written in the article","lemma":"dictionary form","pos":"品詞を日本語で（名詞・動詞・形容詞・副詞・句動詞・熟語など）","ipa":"/IPA/","ja":"この記事での意味（日本語、短く）","other":"ほかの主な意味（日本語、なければ空文字）","ex":"a short new example sentence","exja":"その日本語訳","der":[{"w":"word","pos":"品詞","ja":"意味"}]}],
"quiz":[{"kind":"content","q":"question","choices":["","","",""],"a":0,"why":"日本語の解説"},{"kind":"vocab","w":"word from vocab","q":"“word” の記事での意味は？","choices":["","","",""],"a":0,"why":"日本語の解説"}],
"points":[{"text":"the exact words from the article","kind":"文法|構文|慣用表現|熟語","title":"short pattern name, e.g. not only A but also B / be set to do","ja":"日本語での説明（意味と使い方を2〜3文で）","ex":"a short new example sentence using the pattern","exja":"その日本語訳"}],
"names":[{"text":"the full name exactly as written in the article","also":["other forms of the same name used in the article, e.g. surname only"],"kind":"人名|地名|組織|企業|作品|出来事|その他","ja":"日本語での表記（カタカナや定訳）","note":"どんな人・場所・団体か、この記事での役割を日本語1〜2文で"}]}
Rules:
- vocab: 10 to 14 items worth learning that this student would likely find difficult. Skip names and very basic words. "w" must appear verbatim in the article. "der": 2 to 4 members of the same word family (e.g. decide → decision, decisive, decisively); empty array if none.
- quiz: exactly 6 questions. The first 3 are "content": test understanding of the article's main points, question and choices in simple English, "why" explains in Japanese and names the paragraph number. The last 3 are "vocab": the meaning of a vocab word as used in the article, choices in Japanese.
- "a" is the index (0-3) of the correct choice. All 4 choices must be plausible.
- points: 4 to 8 grammar patterns, sentence structures, idioms or set phrases in the article that this student would find hard to understand. "text" must appear verbatim in the article (2 to 12 words). Do not repeat items already in vocab.
- names: EVERY proper noun in the article: people, places, countries, organisations, companies, parties, works (films, games, albums, books), events and products. Keep multi-word names whole (e.g. "Bank of England", "New York City"). "text" and every item of "also" must appear verbatim in the article. List each name once. Skip "The Guardian".`);
  const points = (j.points || []).filter(x => x && x.text && x.title && x.ja);
  const names = (j.names || []).filter(x => x && x.text && x.ja).map(x => ({ text: String(x.text), also: Array.isArray(x.also) ? x.also.filter(y => typeof y === 'string' && y.trim()) : [], kind: x.kind || '', ja: String(x.ja), note: x.note || '' }));
  const vocab = (j.vocab || []).filter(v => v && v.w).map(v => ({ ...v, der: Array.isArray(v.der) ? v.der.filter(d => d && d.w) : [] }));
  const quiz = (j.quiz || []).filter(q => q && q.q && Array.isArray(q.choices) && q.choices.length >= 2 && q.a >= 0 && q.a < q.choices.length);
  if (!quiz.length) throw new Error('小テストが空');
  return { vocab, quiz, points, names };
}
const STOP = new Set("a an the and or but if of to in on at by for with from as is are was were be been being am do does did done have has had i you he she it we they me him her us them my your his its our their this that these those there here what which who whom whose when where why how not no yes so than then too very can could will would shall should may might must also just about into over after before up down out off more most some any all each other such only own same few many much one two three said says say new mr mrs ms it's don't".split(' '));
function glossWords(a) {
  const seen = new Map();
  for (const p of a.paras) for (const m of p.matchAll(/[A-Za-z][A-Za-z'’\-]*[A-Za-z]|[A-Za-z]/g)) {
    const raw = m[0].replace(/['’]s$/i, ''), w = raw.toLowerCase();
    if (w.length < 3 || STOP.has(w) || COMMON.has(w)) continue;
    seen.set(w, (seen.get(w) || false) || raw === w);
  }
  return [...seen].filter(([, lower]) => lower).map(([w]) => w);
}
async function aiGloss(a) {
  const words = glossWords(a).filter(w => !dict[w]), out = {};
  for (let i = 0; i < words.length; i += 220) {
    const chunk = words.slice(i, i + 220);
    const j = await ai(`A Japanese learner of English reads this news article and may tap any word. For EACH word in the list below, give its part of speech and its meaning AS USED IN THIS ARTICLE, in short Japanese (2 to 12 characters).
Return JSON only: {"g":{"word":"品詞|意味"}} with every listed word as a key, exactly as given (lowercase). 品詞 is one of 名詞・動詞・形容詞・副詞・前置詞・接続詞・代名詞・助動詞・句動詞・熟語・その他. If the word is part of a phrasal verb or idiom in the article, give the meaning of that phrase and use 句動詞 or 熟語.

Article:
${a.paras.join('\n\n')}

Words: ${chunk.join(', ')}`, 16384, 'lite');
    Object.assign(out, j.g || {});
  }
  for (const [k, v] of Object.entries(out)) if (v && !dict[k]) dict[k] = v;
  return out;
}
async function aiTitles(arts) {
  const j = await ai(`Translate these English news headlines into short, natural Japanese headlines.
Return JSON only: {"t":["…"]} with exactly ${arts.length} strings in the same order.

${arts.map((a, i) => `[${i + 1}] ${a.title}`).join('\n')}`, 4096, 'lite');
  return arts.map((_, i) => String((j.t || [])[i] || ''));
}
async function withRetry(label, fn) {
  for (let i = 0; i < 4; i++) {
    if (Date.now() - START > BUDGET_MS) throw new Error('時間切れ');
    try { return await fn(); } catch (e) {
      if (e instanceof Busy && i < 3) { log(label, '回数制限。40秒待つ'); await sleep(40e3); continue; }
      throw e;
    }
  }
}

/* ---------- 本体 ---------- */
async function main() {
  if (!GKEY) { log('GUARDIAN_API_KEY が未登録なので何もしない'); return; }
  const d = today();
  let state = null;
  if (LIVE) {
    try {
      const r = await fetch(LIVE + '?t=' + Date.now());
      if (r.ok) { const box = await r.json(); if (box.date === d) state = await decrypt(box, GKEY); }
    } catch (e) { log('公開中のデータを読めない（初回なら正常）', e.message); }
  }
  if (state && state.date !== d) state = null;
  if (!state) {
    const arts = await pickArticles();
    if (!arts.length) { log('記事が見つからない'); return; }
    state = { date: d, gen: Date.now(), arts };
    log('記事を選んだ:', arts.map(a => a.id).join(', '));
  } else { log('今日の分は公開済み。足りない部分だけ作る'); for (const a of state.arts) for (const [k, v] of Object.entries(a.gloss || {})) if (v && !dict[k]) dict[k] = v; }
  if (!state.arts.some(a => a.fav)) {
    try { const f = await pickFav(d, state.arts.map(a => a.id)); if (f) { state.arts.push(f); log('好きな分野の記事:', f.fav, f.id); } } catch (e) { log('好きな分野の記事に失敗', e.message); }
  }

  const save = async () => {
    await fs.mkdir(path.dirname(OUT), { recursive: true }); await fs.writeFile(OUT, JSON.stringify(await encrypt(state, GKEY)));
    const sorted = Object.fromEntries(Object.entries(dict).sort(([a], [b]) => a < b ? -1 : 1));
    await fs.writeFile(DICT, JSON.stringify(sorted, null, 0).replace(/","/g, '",\n"') + '\n');
  };
  await save();
  if (!AKEY) { log('Geminiのキーがないので訳は作らない'); return; }

  try {
    if (state.arts.some(a => !a.titleJa)) { const t = await withRetry('見出し', () => aiTitles(state.arts)); state.arts.forEach((a, i) => { if (t[i]) a.titleJa = t[i]; }); await save(); }
  } catch (e) { log('見出しの訳に失敗', e.message); }
  const jobs = { tr: aiTranslate, gloss: aiGloss, study: aiStudy };
  const queue = [];
  for (const what of ['tr', 'gloss', 'study']) for (const a of state.arts) if (!a[what] || (what === 'study' && !a.study.names)) queue.push([what, a]); // 固有名詞がまだの小テストも作り直す
  let saving = Promise.resolve();
  const saveSoon = () => (saving = saving.then(save));
  const worker = async () => {
    while (queue.length) {
      if (Date.now() - START > BUDGET_MS) { log('時間切れ。残りは次の回に作る'); return; }
      const [what, a] = queue.shift();
      try { a[what] = await withRetry(what, () => jobs[what](a)); log('作成', what, a.id); await saveSoon(); }
      catch (e) { log('失敗', what, a.id, e.message); }
    }
  };
  await Promise.all([worker(), worker(), worker()]); // 3件ずつ同時に作る
  await saving;
  await save();
  log('完了');
}
main().catch(e => { log('エラー（ニュース塾には影響しない）', e.message); process.exitCode = 0; });
