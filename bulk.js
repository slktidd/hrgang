// HrGang - вкладка «Выгрузка»: управление массовым скачиванием резюме в Google Drive.
(() => {
  const BK = 'hrgang_bulk';
  const URL_KEY = 'hrgang_bulk_webapp';
  const $ = id => document.getElementById(id);

  const send = msg => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, r => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!r || !r.ok) return reject(new Error((r && r.error) || 'нет ответа'));
      resolve(r.result);
    });
  });

  function webappUrl() {
    const u = $('bulkWebapp').value.trim();
    if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(u)) throw new Error('Вставьте ссылку веб-приложения (начинается с https://script.google.com/)');
    chrome.storage.local.set({ [URL_KEY]: u });
    return u;
  }

  function render(s) {
    if (!s) return;
    const n = s.queue ? s.queue.length : 0;
    const pct = n ? Math.round((s.idx / n) * 100) : 0;
    $('bulkBar').style.width = pct + '%';
    const state = s.running ? 'идёт' : (s.idx >= n ? 'завершено' : (s.waitUntil ? 'ждёт лимита hh' : 'на паузе'));
    $('bulkStats').textContent =
      `${state}: ${s.idx} из ${n} (${pct}%) · сохранено ${s.done} · без контактов ${s.noContacts} · недоступно ${s.unavailable} · ошибок ${s.errors}`;
    $('bulkStop').textContent = !s.running && s.stopReason && s.stopReason !== 'пауза' ? s.stopReason : '';
    $('bulkLog').textContent = (s.log || []).join('\n');
  }

  async function act(fn, btn) {
    const old = btn.textContent;
    btn.disabled = true;
    try { await fn(); } catch (e) { $('bulkPingInfo').textContent = '⚠ ' + e.message; } finally { btn.disabled = false; btn.textContent = old; }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const st = await chrome.storage.local.get([URL_KEY, BK]);
    if (st[URL_KEY]) $('bulkWebapp').value = st[URL_KEY];
    render(st[BK]);
    $('tab-bulk').addEventListener('click', () => switchTab('bulk'));

    $('bulkPingBtn').addEventListener('click', e => act(async () => {
      $('bulkPingInfo').textContent = 'Проверяю...';
      const r = await send({ type: 'bulk-ping', webappUrl: webappUrl() });
      if (!r || !r.ok) throw new Error((r && r.error) || 'веб-приложение не ответило');
      $('bulkPingInfo').textContent = `✓ Связь есть. Лист «${r.sheet}»: ссылок ${r.total}, без файла ${r.pending}`;
    }, e.currentTarget));

    const start = (limit, retry) => e => act(async () => {
      $('bulkPingInfo').textContent = 'Получаю список из таблицы...';
      const r = await send({ type: 'bulk-start', webappUrl: webappUrl(), limit, retry });
      $('bulkPingInfo').textContent = r.queued ? `Запущено: ${r.queued} резюме (всего без файла ${r.pending})` : 'Нечего скачивать';
    }, e.currentTarget);
    $('bulkStart50Btn').addEventListener('click', start(50, false));
    $('bulkStartAllBtn').addEventListener('click', e => {
      if (!confirm('Скачать все резюме без файла? Это займёт несколько часов, Chrome должен быть открыт.')) return;
      start(0, false)(e);
    });
    $('bulkRetryBtn').addEventListener('click', start(0, true));
    $('bulkPauseBtn').addEventListener('click', e => act(() => send({ type: 'bulk-pause' }), e.currentTarget));
    $('bulkResumeBtn').addEventListener('click', e => act(() => send({ type: 'bulk-resume' }), e.currentTarget));

    chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[BK]) render(ch[BK].newValue); });
  });
})();
