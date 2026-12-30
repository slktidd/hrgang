// HrGang - Service Worker
// Массовая выгрузка резюме hh в Google Drive через веб-приложение Apps Script.
console.log("HrGang extension loaded");

const BK = 'hrgang_bulk';          // состояние выгрузки
const HH_HOST = 'https://hh.kz';   // вход работодателя - на hh.kz
const PAUSE_MIN = 3000, PAUSE_MAX = 5000;
const MAX_ERRORS_IN_ROW = 3;

let loopActive = false;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const getState = async () => (await chrome.storage.local.get(BK))[BK] || null;
const saveState = s => chrome.storage.local.set({ [BK]: s });

function log(s, text) {
  const t = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  s.log = [`${t} ${text}`, ...(s.log || [])].slice(0, 40);
}

function resumeId(url) {
  const m = String(url).match(/\/resume\/([0-9a-f]{20,})/i);
  return m ? m[1] : '';
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function callWebApp(url, payload) {
  const opts = payload
    ? { method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'text/plain;charset=utf-8' } }
    : { method: 'GET' };
  const r = await fetch(url, { ...opts, credentials: 'include', redirect: 'follow' });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('Веб-приложение ответило не JSON (проверьте ссылку и вход в Google в этом Chrome)');
  }
}

class StopError extends Error {}
class LimitError extends Error {}

// hh сбрасывает дневной лимит просмотров резюме в 2:00 по Астане (UTC+5); продолжаем в 2:05
function nextLimitReset() {
  const now = new Date();
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 5, 0));
  if (t.getTime() <= now.getTime()) t.setUTCDate(t.getUTCDate() + 1);
  return t.getTime();
}

async function fetchResume(id) {
  const r = await fetch(`${HH_HOST}/resume/${id}`, { credentials: 'include' });
  const finalUrl = r.url || '';
  const finalPath = finalUrl ? new URL(finalUrl).pathname : '';
  if (r.status === 429 || /captcha/i.test(finalPath)) throw new StopError('hh показал капчу или ограничение - выгрузка на паузе');
  if (/\/account\/login/.test(finalUrl)) throw new StopError('Нет входа в hh.kz - войдите как работодатель и нажмите «Продолжить»');
  if (r.status === 404) return { unavailable: 'резюме удалено или скрыто' };
  if (r.status === 403) throw new Error('hh вернул 403 (доступ к резюме закрыт)');
  if (!r.ok) throw new Error(`hh ответил ${r.status}`);
  const html = (await r.text()).replace(/&#34;|&quot;/g, '"').replace(/\\u002F/g, '/');
  // Текст про лимит может лежать в переводах страницы, поэтому лимит - только если резюме не отдали
  if (!/resume_converter/.test(html) && /лимит числа просмотров|лимит исчерпан/i.test(html)) throw new LimitError('Дневной лимит hh: 500 резюме');
  // Эти тексты лежат в переводах любой страницы резюме, поэтому смотрим на них только если кнопки скачивания нет
  if (!/resume_converter/.test(html) && /скрыл или удалил/i.test(html)) return { unavailable: 'резюме скрыто или удалено' };
  if (/не робот|подтвердите, что вы|captcha-image|smart-?captcha|g-recaptcha|data-qa="[^"]*captcha/i.test(html) && !/resume_converter/.test(html)) {
    throw new StopError('hh показал капчу: откройте hh.kz в этом профиле, пройдите проверку и нажмите «Продолжить»');
  }
  const nm = html.match(/resume_converter\/([^"?\\]+?)\.(pdf|rtf|doc|txt)/);
  if (!nm) return { unavailable: 'резюме недоступно (нет кнопки скачивания)', nobutton: true };
  let name = nm[1];
  try { name = decodeURIComponent(name); } catch (e) { /* оставляем как есть */ }
  const hasPhone = /\+7[\s(]*\d{3}[)\s]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/.test(html)
    || /"formatted"\s*:\s*"\+?\d[\d\s()-]{9,}"/.test(html);
  return { name, hasPhone };
}

async function fetchPdf(id) {
  const url = `${HH_HOST}/resume_converter/resume.pdf?hash=${id}&type=pdf&hhtmFrom=&hhtmSource=resume&withCommentsAndHistory=false`;
  const r = await fetch(url, { credentials: 'include' });
  if (r.status === 429) throw new StopError('hh ограничил скачивание (429) - выгрузка на паузе');
  if (!r.ok) throw new Error(`PDF: hh ответил ${r.status}`);
  const buf = await r.arrayBuffer();
  const head = String.fromCharCode(...new Uint8Array(buf.slice(0, 5)));
  if (head !== '%PDF-') throw new StopError('Вместо PDF пришла страница (капча или вход) - выгрузка на паузе');
  return buf;
}

async function workerId() {
  const k = 'hrgang_worker_id';
  const got = (await chrome.storage.local.get(k))[k];
  if (got) return got;
  const id = 'w' + Math.random().toString(36).slice(2, 10);
  await chrome.storage.local.set({ [k]: id });
  return id;
}

function appUrl(base, params) {
  return base + (base.includes('?') ? '&' : '?') + new URLSearchParams(params).toString();
}

// Захватить строку в таблице, чтобы вторая копия HrGang её не взяла
async function claimRow(s, row) {
  const r = await callWebApp(appUrl(s.webappUrl, { action: 'claim', row, who: await workerId() }));
  if (!r.ok) throw new Error(r.error || 'не удалось захватить строку');
  return !r.taken;
}

async function releaseRow(s, row) {
  try { await callWebApp(appUrl(s.webappUrl, { action: 'release', row, who: await workerId() })); } catch (e) { /* не страшно */ }
}

async function processItem(s, item) {
  if (!(await claimRow(s, item.row))) return 'taken';
  const id = resumeId(item.url);
  if (!id) {
    await callWebApp(s.webappUrl, { row: item.row, status: 'неверная ссылка' });
    s.errors++;
    return 'bad';
  }
  s.cache = s.cache || {};
  if (s.cache[id]) {
    await callWebApp(s.webappUrl, { row: item.row, link: s.cache[id] });
    s.done++;
    return 'dup';
  }
  const info = await fetchResume(id);
  s.lastUnavailableReason = info.unavailable ? (info.nobutton ? 'nobutton' : 'other') : '';
  if (info.unavailable) {
    await callWebApp(s.webappUrl, { row: item.row, status: info.unavailable });
    s.unavailable++;
    return 'unavailable';
  }
  if (!info.hasPhone) {
    await callWebApp(s.webappUrl, { row: item.row, status: 'нет контактов в резюме' });
    s.noContacts++;
    return 'nocontacts';
  }
  const pdf = await fetchPdf(id);
  const res = await callWebApp(s.webappUrl, {
    row: item.row, id, name: info.name, title: item.title, pdf: toBase64(pdf)
  });
  if (!res.ok) throw new Error(res.error || 'веб-приложение вернуло ошибку');
  s.cache[id] = res.link;
  s.done++;
  return 'ok';
}

async function runLoop() {
  if (loopActive) return;
  loopActive = true;
  let restart = false;
  try {
    let s = await getState();
    let errorsInRow = 0;
    while (s && s.running && s.idx < s.queue.length) {
      const item = s.queue[s.idx];
      try {
        const kind = await processItem(s, item);
        errorsInRow = 0;
        const labels = { ok: 'сохранено', dup: 'дубликат, ссылка проставлена', nocontacts: 'нет контактов', unavailable: 'недоступно', bad: 'неверная ссылка' };
        // Несколько «нет кнопки скачивания» подряд - почти всегда капча или ограничение hh, а не сами резюме
        s.noButtonRow = kind === 'unavailable' && s.lastUnavailableReason === 'nobutton' ? (s.noButtonRow || 0) + 1 : 0;
        if (s.noButtonRow >= 3) {
          s.idx++;
          s.running = false;
          s.noButtonRow = 0;
          s.stopReason = 'Три резюме подряд без кнопки скачивания - похоже на капчу hh. Откройте hh.kz в этом профиле, пройдите проверку и нажмите «Продолжить»';
          log(s, `стоп на строке ${item.row}: ${s.stopReason}`);
          await saveState(s);
          break;
        }
        if (kind === 'taken') {
          s.idx++; // строку уже взяла другая копия или она готова - сразу к следующей, без паузы
          const cur = await getState();
          if (!cur || cur.startedAt !== s.startedAt) { restart = true; break; }
          if (!cur.running) { s.running = false; s.stopReason = cur.stopReason || 'пауза'; await saveState(s); break; }
          if (s.idx >= s.queue.length) { s.running = false; s.finishedAt = Date.now(); log(s, 'готово'); await saveState(s); break; }
          await saveState(s);
          continue;
        }
        log(s, `строка ${item.row}: ${labels[kind] || kind}`);
        s.idx++;
      } catch (e) {
        if (e instanceof LimitError) {
          await releaseRow(s, item.row); // пусть другая копия возьмёт эту строку
          const cur = await getState();
          if (!cur || cur.startedAt !== s.startedAt) { restart = true; break; }
          s.running = false;
          s.waitUntil = nextLimitReset();
          const at = new Date(s.waitUntil).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
          s.stopReason = `Дневной лимит hh (500 резюме) исчерпан. Продолжу сам ${at}, Chrome должен быть открыт`;
          log(s, `лимит hh на строке ${item.row}, жду до ${at}`);
          await saveState(s);
          break;
        }
        if (e instanceof StopError) {
          const cur = await getState();
          if (!cur || cur.startedAt !== s.startedAt) { restart = true; break; }
          s.running = false;
          s.stopReason = e.message;
          log(s, `стоп на строке ${item.row}: ${e.message}`);
          await saveState(s);
          break;
        }
        errorsInRow++;
        s.errors++;
        log(s, `строка ${item.row}: ошибка - ${e.message}`);
        if (errorsInRow >= MAX_ERRORS_IN_ROW) {
          const cur = await getState();
          if (!cur || cur.startedAt !== s.startedAt) { restart = true; break; }
          s.running = false;
          s.stopReason = `${MAX_ERRORS_IN_ROW} ошибки подряд, выгрузка на паузе: ${e.message}`;
          await saveState(s);
          break;
        }
        s.idx++; // пропускаем строку, её можно повторить позже
      }
      if (s.idx >= s.queue.length) {
        s.running = false;
        s.finishedAt = Date.now();
        log(s, 'готово');
      }
      // Пока обрабатывали резюме, пользователь мог нажать «Пауза» или запустить новую выгрузку
      const cur = await getState();
      if (!cur || cur.startedAt !== s.startedAt) { restart = true; break; }
      if (!cur.running && s.running) { s.running = false; s.stopReason = cur.stopReason || 'пауза'; s.log = cur.log; }
      await saveState(s);
      if (!s.running) break;
      await sleep(PAUSE_MIN + Math.random() * (PAUSE_MAX - PAUSE_MIN));
      const fresh = await getState();
      if (!fresh || fresh.startedAt !== s.startedAt) { restart = true; break; }
      if (!fresh.running) break;
      s = fresh;
    }
  } finally {
    loopActive = false;
  }
  if (restart) runLoop(); // запущена новая выгрузка - продолжаем уже её
}

async function startBulk({ webappUrl, limit, retry }) {
  const list = await callWebApp(webappUrl + (webappUrl.includes('?') ? '&' : '?') + 'action=list' + (retry ? '&retry=1' : ''));
  if (!list.ok) throw new Error(list.error || 'не удалось получить список');
  const prev = (await getState()) || {};
  const queue = limit ? list.rows.slice(0, limit) : list.rows;
  const s = {
    running: queue.length > 0, webappUrl, queue, idx: 0,
    total: list.total, pendingAtStart: list.pending,
    done: 0, noContacts: 0, unavailable: 0, errors: 0,
    cache: prev.cache || {}, log: prev.log || [], stopReason: '', waitUntil: 0, startedAt: Date.now(),
    order: list.order || ''
  };
  log(s, queue.length ? `старт: ${queue.length} резюме${list.order ? ', сначала свежие' : ''}` : 'нечего скачивать - у всех строк уже есть ссылка');
  await saveState(s);
  runLoop();
  return { queued: queue.length, pending: list.pending, total: list.total };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === 'bulk-ping') {
      return callWebApp(msg.webappUrl + (msg.webappUrl.includes('?') ? '&' : '?') + 'action=ping');
    }
    if (msg.type === 'bulk-start') return startBulk(msg);
    if (msg.type === 'bulk-pause') {
      const s = await getState();
      if (s) { s.running = false; s.waitUntil = 0; s.stopReason = 'пауза'; log(s, 'пауза'); await saveState(s); }
      return { ok: true };
    }
    if (msg.type === 'bulk-resume') {
      const s = await getState();
      if (s && s.idx < s.queue.length) { s.running = true; s.waitUntil = 0; s.stopReason = ''; log(s, 'продолжение'); await saveState(s); runLoop(); }
      return { ok: true };
    }
    return null;
  })().then(r => sendResponse({ ok: true, result: r }), e => sendResponse({ ok: false, error: e.message }));
  return true;
});

// Сервис-воркер может засыпать: будильник раз в 30 секунд поднимает выгрузку, если она шла
chrome.alarms.create('hrgang-bulk-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async a => {
  if (a.name !== 'hrgang-bulk-keepalive') return;
  const s = await getState();
  if (s && !s.running && s.waitUntil && Date.now() >= s.waitUntil && s.idx < s.queue.length) {
    s.running = true;
    s.waitUntil = 0;
    s.stopReason = '';
    log(s, 'лимит hh обновился, продолжаю');
    await saveState(s);
  }
  if (s && s.running && !loopActive) runLoop();
});
