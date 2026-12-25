// ニュースを集めて、AIで要約・用語解説・小テストを作り、docs/data に保存する。
// GitHub Actions から3時間おきに実行される。外部ライブラリは使わない（Node 22 の標準機能だけ）。
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'docs', 'data');
const ART = path.join(DATA, 'a');
const cfg = JSON.parse(await fs.readFile(path.join(import.meta.dirname, 'feeds.json'), 'utf8'));

const env = process.env;
const PROVIDER = (env.AI_PROVIDER || 'gemini').toLowerCase(); // gemini | openai | mock
const KEEP_MS = (cfg.keepHours || 24) * 3600e3;
const PER_GENRE = Number(env.PER_GENRE_PER_RUN || cfg.perGenrePerRun || 3);
const MAX_PER_RUN = Number(env.MAX_PER_RUN || 30);
const INTERVAL = Number(env.REQ_INTERVAL_MS || 4500); // 無料枠の1分あたり回数を超えないための間隔
const now = Date.now();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const idOf = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function readJSON(p, fallback) { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return fallback; } }
async function writeJSON(p, v) { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(v, null, 1) + '\n'); }

// ---------- RSS ----------
const decode = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = s => decode(s).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i')); return m ? m[1] : ''; };

export function parseFeed(xml) {
  const out = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks) {
    let link = strip(tag(b, 'link'));
    if (!link) { const m = b.match(/<link[^>]*href="([^"]+)"/i); if (m) link = decode(m[1]); }
    const title = strip(tag(b, 'title'));
    const desc = strip(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'));
    const date = strip(tag(b, 'pubDate') || tag(b, 'dc:date') || tag(b, 'updated') || tag(b, 'published'));
    if (title && /^https?:\/\//.test(link)) out.push({ title, link, desc, date: Date.parse(date) || null });
  }
  return out;
}

async function get(url, ms = 15000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (personal news study app)', 'accept-language': 'ja' }, redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}

// 記事ページから本文らしい文章を取り出す（AIに読ませるだけで、保存・公開はしない）
export async function articleText(link) {
  try {
    let html = await get(link);
    // Yahoo!ニュースの「ピックアップ」ページは短いので、リンク先の記事本文を読む
    if (/news\.yahoo\.co\.jp\/pickup\//.test(link)) {
      const m = html.match(/href="(https:\/\/news\.yahoo\.co\.jp\/articles\/[0-9a-f]+)[^"]*"/);
      if (m) { try { html = await get(m[1]); } catch {} }
    }
    const og = (html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i) || [])[1] || '';
    const scope = (html.match(/<article[\s\S]*?<\/article>/i) || [html])[0];
    let paras = [...scope.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map(m => strip(m[1])).filter(t => t.length > 25);
    // 本文が画面の部品（script内のデータ）に入っているサイト向け：日本語の長い文字列を拾う
    if (paras.join('').length < 400) {
      const fromScripts = [];
      for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
        for (const q of m[1].matchAll(/"((?:[^"\\]|\\.){60,})"/g)) {
          let t; try { t = JSON.parse('"' + q[1] + '"'); } catch { continue; }
          t = strip(t);
          if ((t.match(/[ぁ-んァ-ヶ一-龠]/g) || []).length > t.length * 0.4 && !fromScripts.includes(t)) fromScripts.push(t);
        }
      }
      if (fromScripts.join('').length > paras.join('').length) paras = fromScripts;
    }
    return (decode(og) + '\n' + paras.join('\n')).slice(0, 5000).trim();
  } catch (e) { return ''; }
}

const sourceName = link => {
  const h = new URL(link).hostname;
  if (h.includes('nhk')) return 'NHK';
  if (h.includes('yahoo')) return 'Yahoo!ニュース';
  if (h.includes('itmedia')) return 'ITmedia';
  return h.replace(/^www\./, '');
};

// ---------- AI ----------
let geminiModels = env.GEMINI_MODEL ? [env.GEMINI_MODEL] : [];
async function pickGeminiModels() {
  if (geminiModels.length) return geminiModels;
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': env.GEMINI_API_KEY } });
  if (!r.ok) throw new Error('モデル一覧の取得に失敗 HTTP ' + r.status);
  const list = (await r.json()).models || [];
  const ok = list.filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /flash-lite/.test(m.name) && !/tts|image|audio|live/.test(m.name));
  const score = m => { const v = (m.name.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1]; return (parseFloat(v) || 0) * 10 - (/preview|exp/.test(m.name) ? 5 : 0); };
  ok.sort((a, b) => score(b) - score(a));
  if (!ok.length) throw new Error('Flash-Lite のモデルが見つからない');
  geminiModels = ok.slice(0, 3).map(m => m.name.replace(/^models\//, ''));
  log('使うモデル:', geminiModels.join(' → '));
  return geminiModels;
}

class QuotaError extends Error {}
class BusyError extends Error {} // AI側が混んでいる（503など）。次の回にやり直す

async function geminiOnce(model, prompt) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } })
  });
  if (r.status === 429) throw new QuotaError('無料枠の上限（429）');
  if (r.status >= 500) throw new BusyError('Gemini HTTP ' + r.status);
  if (!r.ok) throw new Error('Gemini HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  return (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
}

async function callAI(prompt) {
  if (PROVIDER === 'mock') return JSON.stringify(mockAnswer(prompt));
  if (PROVIDER === 'gemini') {
    // 混んでいたら少し待って再挑戦し、だめなら次のモデルに切り替える
    let last;
    for (const model of await pickGeminiModels()) {
      for (const wait of [0, 8000, 20000]) {
        if (wait) await sleep(wait);
        try { return await geminiOnce(model, prompt); }
        catch (e) { if (!(e instanceof BusyError)) throw e; last = e; }
      }
    }
    throw last;
  }
  // OpenAI互換（Groq / Cloudflare / OpenRouter など）
  const r = await fetch(env.OPENAI_BASE_URL.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.OPENAI_API_KEY },
    body: JSON.stringify({ model: env.OPENAI_MODEL, temperature: 0.4, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] })
  });
  if (r.status === 429) throw new QuotaError('無料枠の上限（429）');
  if (r.status >= 500) throw new BusyError('AI HTTP ' + r.status);
  if (!r.ok) throw new Error('AI HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return (await r.json()).choices?.[0]?.message?.content || '';
}

function parseJSON(t) {
  t = String(t || '').trim(); const m = t.match(/```(?:json)?\s*([\s\S]*?)```/); if (m) t = m[1].trim();
  try { const v = JSON.parse(t); return Array.isArray(v) ? v[0] : v; } catch {}
  // 最初の { から、対応する } までを取り出す
  const a = t.indexOf('{'); if (a < 0) throw new Error('JSONなし');
  let depth = 0, inStr = false, esc = false;
  for (let i = a; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) return JSON.parse(t.slice(a, i + 1));
  }
  throw new Error('JSONが途中で切れている');
}

function promptFor(it, genre, text) {
  return `あなたは、ニュースを読む習慣をつけたい大学生のための解説者です。下の記事情報だけを根拠に、日本語で解説を作ってください。
記事の文章をそのまま書き写さず、自分の言葉で書いてください。記事情報から読み取れないことは書かないか、「〜とみられる」など推測とわかる書き方にしてください。
要約しすぎないでください。記事にある具体的な事実（誰が、何を、いつ、どこで、数字や金額、発言の中身、今後の予定）はできるだけ残して、詳しく書いてください。
記事に出てくる専門用語・制度名・法律名・手続きの名前などの難しい言葉は、やさしい言葉に言い換えずにそのまま本文に入れてください。読者は解説をタップして意味を学びます。
制度の仕組みや言葉の意味など、一般に確かな背景知識は補って説明してかまいません。ただし記事にない新しい事実（数字、日付、発言など）は付け足さないでください。記事の配信日時や「〜で報じられた」といった、ニュースそのものについての文は書かないでください。

ジャンル: ${genre}
見出し: ${it.title}
配信元: ${sourceName(it.link)}
記事情報:
${(text || it.desc || '（本文を取得できなかった）').slice(0, 5000)}

次の形のJSONだけを返してください:
{"gist":"何が起きたかを1文で（60字以内）",
"level":"やさしい|ふつう|むずかしい",
"summary":["要点1（60字以内）","要点2","要点3","要点4（必要なら）"],
"body":"解説本文（700〜1000字、段落は\\nで区切る）。①何が起きたか（具体的な事実を詳しく） ②背景・経緯 ③なぜ重要か・今後どうなるか の順。難しい用語は〔用語〕のように〔〕で囲む（同じ語は最初の1回だけ）。",
"terms":[{"term":"〔〕で囲んだ語と完全に同じ表記（〔〕は付けない）","yomi":"ひらがなの読み","explain":"中学生にもわかる説明（100字以内）。この記事での意味にも触れる"}],
"impact":"自分の生活や、将来の仕事（エンタメ・コンテンツ業界など）にどう関係しうるか（1〜2文）",
"views":[{"side":"立場の名前","text":"その立場の主張（60字以内）"}],
"quiz":[{"q":"問題文","choices":["正解","誤答","誤答","誤答"],"answer":0,"explain":"解説（70字以内）"}],
"next":"このテーマで次に注目すべき点（1文）"}
〔〕で囲むのは、ニュースをふだん読まない大学生が意味を正確に説明できないと思われる言葉です。法律名、制度名、行政の手続き、経済・金融の用語、業界用語、略語はたいてい当てはまるので、迷ったら囲んでください（例: 予報業務、気象業務法、公選法違反、書類送検、特別防衛監察、資本提携、行政指導、基礎的財政収支、政党要件）。
誰でも知っている言葉には付けないでください（例: 政府、首相、選挙、警察、会社名・人名・国名・地名、ホンダ、トヨタ、スマートフォン、AI、物価、個人情報）。1記事あたり4〜8語を目安にしてください。termsには〔〕で囲んだ語を全部、同じ順番で入れてください。
viewsは意見が分かれる論点があるときだけ2〜3個、なければ空配列。quizは3問で、記事の内容の理解を問う問題2問と、用語の意味を問う問題1問。誤答はもっともらしいものにする。`;
}

const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const S = (v, n = 2000) => String(v ?? '').slice(0, n);

// 誰でも知っている言葉は、AIが解説を付けても外す
const COMMON = new Set(['AI', 'ＡＩ', 'ATM', 'ＡＴＭ', 'SNS', 'ＳＮＳ', '国連', '消費税', '警察', '政府', '首相', '選挙', '株価', '提携', 'スマートフォン', 'スマホ', 'インターネット', '個人情報', '物価', '円安', '円高', '金融機関']);
function dropCommon(d) {
  const drop = new Set((d.terms || []).map(t => String(t.term).replace(/[〔〕]/g, '').trim()).filter(t => COMMON.has(t)));
  for (const w of COMMON) drop.add(w);
  const unwrap = v => typeof v === 'string' ? v.replace(/〔([^〕]{1,40})〕/g, (m, t) => drop.has(t.trim()) ? t : m) : v;
  d.body = unwrap(d.body); d.impact = unwrap(d.impact); d.next = unwrap(d.next);
  if (Array.isArray(d.summary)) d.summary = d.summary.map(unwrap);
  d.terms = (d.terms || []).filter(t => !drop.has(String(t.term).replace(/[〔〕]/g, '').trim()));
  return d;
}

function clean(d) {
  if (!d || !d.body || !Array.isArray(d.quiz)) throw new Error('形式が不正');
  d = dropCommon(d);
  const quiz = d.quiz.slice(0, 5).map(q => {
    const choices = (q.choices || []).map(c => S(c, 200)); const ans = choices[q.answer | 0]; const ch = shuffle(choices);
    return { q: S(q.q, 300), choices: ch, answer: ch.indexOf(ans), explain: S(q.explain, 300) };
  }).filter(q => q.answer >= 0 && q.choices.length >= 2);
  return {
    gist: S(String(d.gist || '').replace(/[〔〕]/g, ''), 200), level: S(d.level, 20),
    summary: (d.summary || []).slice(0, 4).map(s => S(s, 200)),
    body: S(d.body, 4000),
    terms: (d.terms || []).filter(t => t && t.term).slice(0, 14).map(t => ({ term: S(String(t.term).replace(/[〔〕]/g, '').trim(), 40), yomi: S(t.yomi, 60), explain: S(t.explain, 300) })),
    impact: S(d.impact, 400), views: (d.views || []).slice(0, 3).map(v => ({ side: S(v.side, 40), text: S(v.text, 200) })),
    quiz, next: S(d.next, 300)
  };
}

function mockAnswer(prompt) {
  const t = (prompt.match(/見出し: (.*)/) || [])[1] || '';
  return { title: t.slice(0, 30), gist: 'テスト用の要約', level: 'ふつう', summary: ['要点1', '要点2', '要点3'], body: '背景として〔インフレ〕が続く。\n日銀は〔政策金利〕を上げた。', terms: [{ term: 'インフレ', yomi: 'いんふれ', explain: '物価が上がり続けること' }, { term: '政策金利', yomi: 'せいさくきんり', explain: '中央銀行が決める金利' }], impact: '影響', views: [], quiz: [{ q: '問1', choices: ['正', '誤1', '誤2', '誤3'], answer: 0, explain: '解説' }, { q: '問2', choices: ['正', '誤1', '誤2', '誤3'], answer: 0, explain: '解説' }, { q: '問3', choices: ['正', '誤1', '誤2', '誤3'], answer: 0, explain: '解説' }], next: '次' };
}

// ---------- main ----------
export async function main() {
  await fs.mkdir(ART, { recursive: true });
  const index = await readJSON(path.join(DATA, 'index.json'), { items: [] });
  const seen = await readJSON(path.join(DATA, 'seen.json'), {});
  const fails = await readJSON(path.join(DATA, 'fails.json'), {});

  // 1. 24時間たった記事を消す
  const keep = index.items.filter(x => now - x.collectedAt < KEEP_MS);
  const removed = index.items.length - keep.length;
  const keepIds = new Set(keep.map(x => x.id));
  for (const f of await fs.readdir(ART)) if (f.endsWith('.json') && !keepIds.has(f.slice(0, -5))) await fs.rm(path.join(ART, f));
  for (const [k, t] of Object.entries(seen)) if (now - t > 3 * KEEP_MS) delete seen[k];
  log(`古い記事を${removed}本削除`);

  // 予備の定期実行：直前の回で集めていれば今回は集めない
  const skip = env.RUN_EVENT === 'schedule' && index.updated && now - index.updated < 100 * 60e3;
  if (skip) log('直前の回で集めたばかりなので、今回は新しい記事を集めない（古い記事の削除だけ）');

  const hasKey = PROVIDER === 'mock' || (PROVIDER === 'gemini' ? !!env.GEMINI_API_KEY : !!(env.OPENAI_API_KEY && env.OPENAI_BASE_URL && env.OPENAI_MODEL));
  let added = 0, failed = 0, quota = false; const addedMetas = [];
  if (!hasKey) log('AIのキーが未設定なので、記事の収集はスキップ（古い記事の削除だけ行う）');
  else if (!skip) {
    // 2. RSSから新しい記事を選ぶ
    const titles = new Set(keep.map(x => x.origTitle));
    const queue = [];
    for (const g of cfg.genres) {
      let cands = [];
      for (const url of g.feeds) {
        try { cands.push(...parseFeed(await get(url))); } catch (e) { log('RSS取得失敗', url, e.message); }
      }
      cands = cands.filter(c => !c.date || now - c.date < KEEP_MS)
        .map(c => ({ ...c, id: idOf(c.link) }))
        .filter(c => !seen[c.id] && !keepIds.has(c.id) && !titles.has(c.title))
        .filter(c => !(cfg.exclude || []).some(w => c.title.includes(w)))
        .sort((a, b) => (b.date || 0) - (a.date || 0));
      const picked = []; for (const c of cands) { if (picked.length >= PER_GENRE) break; if (!picked.some(p => p.title === c.title || p.id === c.id) && !queue.some(q => q.id === c.id || q.title === c.title)) picked.push(c); }
      queue.push(...picked.map(c => ({ ...c, genre: g.name })));
    }
    // ジャンルが偏らないように順番を混ぜる
    const order = []; const byG = cfg.genres.map(g => queue.filter(q => q.genre === g.name));
    for (let i = 0; order.length < queue.length; i++) for (const arr of byG) if (arr[i]) order.push(arr[i]);
    log(`新しい記事の候補 ${order.length}本`);

    // 3. AIで解説を作る
    for (const it of order.slice(0, MAX_PER_RUN)) {
      try {
        const text = await articleText(it.link);
        const d = clean(parseJSON(await callAI(promptFor(it, it.genre, text))));
        const meta = { id: it.id, genre: it.genre, title: it.title, origTitle: it.title, source: sourceName(it.link), url: it.link, date: it.date ? new Date(it.date).toISOString() : null, collectedAt: now, gist: d.gist, level: d.level };
        await writeJSON(path.join(ART, it.id + '.json'), { ...meta, ...d });
        keep.unshift(meta); keepIds.add(it.id); seen[it.id] = now; added++; addedMetas.push(meta);
        log('作成', it.genre, meta.title);
      } catch (e) {
        if (e instanceof QuotaError) { quota = true; log('AIの無料枠の上限に達したので、今回はここまで'); break; }
        failed++; log('失敗', it.title, e.message);
        // AIが混んでいただけなら次の回にやり直す。それ以外は2回失敗したらあきらめる
        if (!(e instanceof BusyError)) { fails[it.id] = (fails[it.id] || 0) + 1; if (fails[it.id] >= 2) seen[it.id] = now; }
      }
      await sleep(INTERVAL);
    }
  }

  const uniq = new Map(); for (const x of keep) if (!uniq.has(x.id)) uniq.set(x.id, x);
  keep.length = 0; keep.push(...uniq.values());
  keep.sort((a, b) => b.collectedAt - a.collectedAt || String(b.date).localeCompare(String(a.date)));
  await writeJSON(path.join(DATA, 'index.json'), { updated: skip ? index.updated : now, items: keep });
  await writeJSON(path.join(DATA, 'seen.json'), seen);
  for (const k of Object.keys(fails)) if (seen[k]) delete fails[k];
  await writeJSON(path.join(DATA, 'fails.json'), fails);
  // 新着を通知する材料を書き出す（深夜0〜7時は鳴らさない）
  const jstHour = (new Date(now).getUTCHours() + 9) % 24;
  if (added > 0 && jstHour >= 7) await fs.writeFile(env.NOTIFY_FILE || '/tmp/news-notify.json', JSON.stringify({ added, items: addedMetas.map(m => ({ genre: m.genre, title: m.title })) }));
  else if (added > 0) log('深夜なので通知はしない');
  log(`完了: 追加${added}本 / 失敗${failed}本 / 保存中${keep.length}本${quota ? ' / 無料枠の上限で途中終了' : ''}`);
}

if (process.argv[1] === import.meta.filename) await main();
