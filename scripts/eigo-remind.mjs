// NewsForgeの毎晩の通知を送る（アプリの「通知をオンにする」で作った EIGO_PUSH_CONFIG を使う）
// 中身（まだ／クリア済み）はiPhone側の通知係が、その日の記録を見て決める
import { createRequire } from 'node:module';
const PAGE = 'https://nakaneko225-ship-it.github.io/news-juku/eigo/';
const raw = process.env.EIGO_PUSH_CONFIG;
if (!raw) { console.log('EIGO_PUSH_CONFIG が未登録なので通知しない'); process.exit(0); }
let cfg; try { cfg = JSON.parse(raw); } catch { console.log('EIGO_PUSH_CONFIG の形式が正しくない。アプリでもう一度コピーして登録し直してね'); process.exit(0); }
const require = createRequire((process.env.WEBPUSH_DIR || '/tmp/wp/node_modules') + '/');
const webpush = require('web-push');
webpush.setVapidDetails(PAGE, cfg.pub, cfg.priv);
const msg = { type: 'remind', title: '今日の目標がまだです', body: '今日のニュースを1本読んでみよう。' };
try {
  const r = await webpush.sendNotification(cfg.sub, JSON.stringify(msg), { TTL: 2 * 3600, urgency: 'high' });
  console.log('通知を送った', r.statusCode);
} catch (e) {
  if (e.statusCode === 404 || e.statusCode === 410) console.log('通知の登録が切れている。アプリの「通知をオンにする」をもう一度押して、EIGO_PUSH_CONFIG を登録し直してね');
  else console.log('通知を送れなかった', e.statusCode || '', e.body || e.message);
}
