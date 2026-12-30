/**
 * HrGang - приёмник резюме для Google Таблицы «HH выгрузка».
 * Расширение HrGang присылает сюда PDF резюме, скрипт кладёт файл
 * в закрытую папку Google Drive и пишет ссылку в столбец «Резюме в Drive».
 *
 * Развёртывание: Начать развёртывание → Веб-приложение,
 * «Выполнять от имени: Я», «У кого есть доступ: Только я».
 *
 * Разработчик: Иванов Дмитрий · t.me/iddcoach
 */

const SHEET_NAME = 'CivAseReport_65267703 (копия)'; // лист со ссылками на резюме
const LINK_HEADER = 'Резюме в Drive';               // новый столбец справа
const FOLDER_NAME = 'Резюме HH (закрытое хранилище)';
const URL_HEADERS = ['ссылка', 'link', 'url'];
const TITLE_HEADERS = ['название', 'должность', 'название резюме'];
const DATE_HEADERS = ['дата', 'дата просмотра', 'дата обновления резюме'];
const STATUS_PREFIX = '⚠ ';
// Приоритет: ТМ (телемаркетологи, операторы колл-центра), МОП, РОП - первыми; остальные в конце очереди
function isPriority_(title) {
  const t = String(title || '').toLowerCase();
  if (/телемаркет/.test(t)) return true;
  if (/(оператор|специалист)[^,;/]*(call|колл|кол-центр|кол центр|контакт)/.test(t)) return true;
  if (/продаж|продавец|sales/.test(t)) return true; // МОП, РОП, специалисты по продажам
  return /(^|[^а-яё])роп([^а-яё]|$)/.test(t);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sh) throw new Error('Не найден лист «' + SHEET_NAME + '»');
  return sh;
}

function headers_(sh) {
  const lastCol = Math.max(sh.getLastColumn(), 1);
  return sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim().toLowerCase());
}

function findCol_(hdr, names) {
  for (const n of names) {
    const i = hdr.indexOf(n);
    if (i >= 0) return i + 1;
  }
  return 0;
}

function linkCol_(sh) {
  const hdr = headers_(sh);
  const i = hdr.indexOf(LINK_HEADER.toLowerCase());
  if (i >= 0) return i + 1;
  const col = sh.getLastColumn() + 1;
  sh.getRange(1, col).setValue(LINK_HEADER).setFontWeight('bold');
  return col;
}

function folder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) { /* папку удалили - найдём или создадим заново */ }
  }
  const it = DriveApp.getFoldersByName(FOLDER_NAME);
  const f = it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER_NAME);
  props.setProperty('FOLDER_ID', f.getId());
  return f;
}

// Дата из ячейки: объект Date или строка «31.07.2026 14:28:22» -> миллисекунды (0, если не распознана)
function dateMs_(v) {
  if (v instanceof Date) return v.getTime();
  const m = String(v).match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  const t = Date.parse(String(v));
  return isNaN(t) ? 0 : t;
}

function safeName_(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

// Захват строки копией HrGang, чтобы две копии не качали одно и то же.
// GET ?action=claim&row=N&who=ID -> {ok, taken}; ?action=release&row=N&who=ID - отпустить
function claim_(e) {
  const row = parseInt(e.parameter.row, 10);
  const who = String(e.parameter.who || '');
  if (!(row >= 2) || !who) return json_({ ok: false, error: 'нужны row и who' });
  const cache = CacheService.getScriptCache();
  const key = 'claim_' + row;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (e.parameter.action === 'release') {
      if (cache.get(key) === who) cache.remove(key);
      return json_({ ok: true });
    }
    const sh = sheet_();
    const lCol = findCol_(headers_(sh), [LINK_HEADER.toLowerCase()]);
    if (lCol) {
      const cur = String(sh.getRange(row, lCol).getValue()).trim();
      if (cur && cur.indexOf('нет кнопки скачивания') < 0) return json_({ ok: true, taken: true, reason: 'done' });
    }
    const owner = cache.get(key);
    if (owner && owner !== who) return json_({ ok: true, taken: true, reason: 'claimed' });
    cache.put(key, who, 6 * 3600);
    return json_({ ok: true, taken: false });
  } finally {
    lock.releaseLock();
  }
}

// GET ?action=ping  - проверка связи
// GET ?action=list[&retry=1] - строки без ссылки (retry=1 - ещё и с пометкой ⚠)
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || 'ping';
    if (action === 'claim' || action === 'release') return claim_(e);
    const sh = sheet_();
    const hdr = headers_(sh);
    const urlCol = findCol_(hdr, URL_HEADERS) || 1;
    const titleCol = findCol_(hdr, TITLE_HEADERS);
    const dateCol = findCol_(hdr, DATE_HEADERS);
    const lCol = findCol_(hdr, [LINK_HEADER.toLowerCase()]);
    const last = sh.getLastRow();
    if (last < 2) return json_({ ok: true, sheet: SHEET_NAME, pending: 0, rows: [] });
    const urls = sh.getRange(2, urlCol, last - 1, 1).getValues();
    const titles = titleCol ? sh.getRange(2, titleCol, last - 1, 1).getValues() : null;
    const links = lCol ? sh.getRange(2, lCol, last - 1, 1).getValues() : null;
    const dates = dateCol ? sh.getRange(2, dateCol, last - 1, 1).getValues() : null;
    const retry = e && e.parameter && e.parameter.retry === '1';
    // Несколько копий HrGang: ?part=1 берёт нечётные строки, ?part=2 - чётные (?parts=N для N копий)
    const parts = Math.max(parseInt(e && e.parameter && e.parameter.parts, 10) || 2, 1);
    const part = parseInt(e && e.parameter && e.parameter.part, 10) || 0;
    let priority = 0;
    const rows = [];
    let total = 0;
    for (let i = 0; i < urls.length; i++) {
      const url = String(urls[i][0]).trim();
      if (!/\/resume\/[0-9a-f]{20,}/i.test(url)) continue;
      total++;
      const cur = links ? String(links[i][0]).trim() : '';
      // Пометка «нет кнопки скачивания» могла быть из-за дневного лимита hh - такие строки берём повторно
      const legacy = cur.indexOf('нет кнопки скачивания') >= 0;
      if (cur && !legacy && !(retry && cur.indexOf(STATUS_PREFIX) === 0)) continue;
      if (part && ((i + 2) % parts) !== (part % parts)) continue;
      const title = titles ? String(titles[i][0]).trim() : '';
      const p = isPriority_(title) ? 0 : 1;
      if (!p) priority++;
      rows.push({ row: i + 2, url: url, title: title, t: dates ? dateMs_(dates[i][0]) : 0, p: p });
    }
    // Сначала ТМ, МОП, РОП, внутри - самые свежие; потом остальные, тоже от свежих
    rows.sort((a, b) => (a.p - b.p) || (b.t - a.t) || (a.row - b.row));
    if (action === 'list') return json_({ ok: true, sheet: SHEET_NAME, total: total, pending: rows.length, priority: priority, order: dates ? 'newest' : '', rows: rows });
    return json_({ ok: true, sheet: SHEET_NAME, total: total, pending: rows.length, priority: priority });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

// POST {row, id, name, title, pdf(base64)} - сохранить файл и вписать ссылку
// POST {row, link} - вписать готовую ссылку (дубликат резюме)
// POST {row, status} - вписать пометку (нет контактов, ошибка)
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const data = JSON.parse(e.postData.contents);
    const row = parseInt(data.row, 10);
    if (!(row >= 2)) throw new Error('Неверный номер строки');
    let link = '';
    if (data.pdf) {
      const fname = [safeName_(data.name) || 'Без имени', safeName_(data.title), String(data.id || '').slice(0, 10)]
        .filter(Boolean).join(' - ') + '.pdf';
      const blob = Utilities.newBlob(Utilities.base64Decode(data.pdf), 'application/pdf', fname);
      link = folder_().createFile(blob).getUrl();
    } else if (data.link) {
      link = String(data.link);
    }
    lock.waitLock(20000);
    const sh = sheet_();
    const col = linkCol_(sh);
    const value = link || (STATUS_PREFIX + safeName_(data.status || 'ошибка'));
    sh.getRange(row, col).setValue(value);
    return json_({ ok: true, row: row, link: link });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) { /* нет блокировки */ }
  }
}
