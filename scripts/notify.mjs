// 新しく届いたニュースをiPhoneに通知する（ニュース塾の「通知をオンにする」で作った PUSH_CONFIG を使う）
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';

const FILE = process.env.NOTIFY_FILE || '/tmp/news-notify.json';
const PAGE = 'https://nakaneko225-ship-it.github.io/news-juku/';
const ORDER = ['政治', '経済', '国際', '社会', 'テクノロジー', '科学・環境', 'エンタメ', 'スポーツ'];

export function buildMessage(info, genres = []) {
  const pri = [...genres, ...ORDER.filter(g => !genres.includes(g))];
  const items = info.items.slice().sort((a, b) => pri.indexOf(a.genre) - pri.indexOf(b.genre));
  const picked = [];
  for (const g of pri) { const it = items.find(x => x.genre === g && !picked.includes(x)); if (it && picked.length < 3) picked.push(it); }
  for (const it of items) if (picked.length < 3 && !picked.includes(it)) picked.push(it);
  const cut = s => (s.length > 30 ? s.slice(0, 29) + '…' : s);
  return {
    title: `ニュース塾 新着${info.added}本`,
    body: picked.map(x => '・' + cut(x.title)).join('\n'),
    url: './'
  };
}

async function main() {
  const raw = process.env.PUSH_CONFIG;
  if (!raw) { console.log('PUSH_CONFIG が未登録なので通知しない'); return; }
  let info; try { info = JSON.parse(await fs.readFile(FILE, 'utf8')); } catch { console.log('今回は通知する新着なし'); return; }
  let cfg; try { cfg = JSON.parse(raw); } catch { console.log('PUSH_CONFIG の形式が正しくない。アプリでもう一度コピーして登録し直してね'); return; }
  const require = createRequire((process.env.WEBPUSH_DIR || '/tmp/wp/node_modules') + '/');
  const webpush = require('web-push');
  webpush.setVapidDetails(PAGE, cfg.pub, cfg.priv);
  const msg = buildMessage(info, cfg.genres || []);
  try {
    const r = await webpush.sendNotification(cfg.sub, JSON.stringify(msg), { TTL: 6 * 3600, urgency: 'normal' });
    console.log('通知を送った', r.statusCode, msg.title);
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) console.log('通知の登録が切れている。アプリの「通知をオンにする」をもう一度押して、PUSH_CONFIG を登録し直してね');
    else console.log('通知を送れなかった', e.statusCode || '', e.body || e.message);
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main();
