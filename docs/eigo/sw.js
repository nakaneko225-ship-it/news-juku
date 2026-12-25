// NewsForgeの通知係。毎晩の通知が届いたら、アプリが置いた「今日の状態」を見て中身を決める
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
const today = (t = Date.now()) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
function readState() {
  return new Promise(res => {
    try {
      const rq = indexedDB.open('newsforge', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('kv');
      rq.onsuccess = () => { try { const g = rq.result.transaction('kv').objectStore('kv').get('state'); g.onsuccess = () => res(g.result || null); g.onerror = () => res(null); } catch { res(null); } };
      rq.onerror = () => res(null);
    } catch { res(null); }
  });
}
function message(st) {
  const td = today(), yd = today(Date.now() - 864e5);
  if (st && st.d === td && st.met) return { title: `今日もクリア 🔥${st.cur}日`, body: 'この調子。明日も記事1本から。' };
  if (st && st.d === td) {
    const left = [];
    if (st.rg && st.r < st.rg) left.push(`記事あと${st.rg - st.r}本`);
    if (st.cg && st.c < st.cg) left.push(`カードあと${st.cg - st.c}枚`);
    return { title: '今日の目標がまだです', body: (st.base ? `連続${st.base}日を守ろう。` : '') + (left.length ? left.join('、') + '。' : '今夜のうちに少しだけ。') };
  }
  const keep = st && st.d === yd ? (st.met ? st.cur : st.base) : 0;
  return { title: '今日の目標がまだです', body: keep ? `連続${keep}日を守ろう。今夜のうちに記事1本から。` : '今日のニュースを1本読んでみよう。' };
}
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(readState().then(st => {
    const m = d.type === 'remind' ? message(st) : { title: d.title || 'NewsForge', body: d.body || '' };
    return self.registration.showNotification(m.title, { body: m.body, icon: 'icon-180.png', badge: 'icon-180.png', tag: 'remind', data: { url: './' } });
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL('./', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
