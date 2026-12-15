/**
 * ytng.js — Your Tongue Client Script (CDN)
 * Version: 1.8.0
 *
 * Profiles:
 *   standard — server recon on exploreOnce(); passive collect after.
 *   spa      — Base44/Lovable: exploreOnce() + one-time client route walk for DOM.
 *
 * On connect: data-onboarding-explore="1" or Ytng.exploreOnce() (runs once).
 * Repeat recon: explicit only (UI, cron, pipeline) — not from passive visits.
 *
 * Modes after explore: collect (updates), gender via data-mode or init(); the Gender
 * widget is decided by the server's runtime config for the key, never by the tag.
 *
 * ⛔ The script never changes the texts of the page (owner decision, 2026-10-06):
 * «мы должны менять в источнике тексты». Until 1.8.0 a 'deliver' mode fetched a
 * translation bundle and put our texts over the page in the visitor's browser
 * while the site source stayed the same. That mode, the bundle fetch, the
 * pre-paint cache apply and the language watcher are deleted. Texts are changed
 * in the site source by a connector or adapter. The script collects texts for
 * the scanner and runs the Gender widget when the account is entitled — the
 * widget is the only thing that may act in the browser.
 */

(function (window, document) {
  'use strict';

  // ─── Constants ──────────────────────────────────────────────────────────────

  const API_BASE       = 'https://api.ytng.io/v1';
  const STORAGE_PREFIX = '__ytng_';
  const SCRIPT_VERSION = '1.8.0';
  /**
   * Секрет сессии нашего сканера (аудит 08.11.2026): токен скана в адресе
   * виден всем скриптам страницы, секрет — нет. Наш браузер кладёт его на
   * window одноразовым замыканием ДО скриптов документа
   * (services/pipeline/stages/scanBrowser.mjs, installScanSecretOnce); снипет
   * забирает его один раз при старте сессии скана, после чего свойство
   * исчезает. Едет в каждой партии как scan_secret; приёмник без него партию
   * сессии не принимает.
   */
  let _scanSecret = null;
  const COLLECT_BATCH_SIZE = 50;
  const EXPLORE_RENDER_MIN_MS = 300;
  const EXPLORE_RENDER_MAX_MS = 900;
  const EXPLORE_ROUTE_RETRY_MS = 2000;
  const EXPLORE_SERVER_ROUTE_ATTEMPTS = 8;
  const SPA_PLATFORMS = new Set(['base44', 'lovable']);

  function readScoutFlags(scriptTag, options) {
    const tag = scriptTag || (typeof document !== 'undefined' ? document.querySelector('script[data-key]') : null);
    const sweepAttr = tag?.getAttribute('data-locale-sweep');
    const i18nAttr = tag?.getAttribute('data-collect-i18n');
    const scoutMode = options?.scoutMode || tag?.getAttribute('data-scout-mode') || '';
    const localeSweep = options?.localeSweep != null
      ? !!options.localeSweep
      : (sweepAttr === '1' || sweepAttr === 'true');
    const collectI18n = options?.collectI18n != null
      ? !!options.collectI18n
      : (i18nAttr === '1' || i18nAttr === 'true');
    return {
      scoutMode,
      localeSweep,
      localeSweepMode: options?.localeSweepMode || tag?.getAttribute('data-locale-sweep-mode') || 'none',
      collectI18n,
    };
  }

  function mergeScoutIntoConfig(config, scriptTag, options) {
    const tag = scriptTag || (typeof document !== 'undefined' ? document.querySelector('script[data-key]') : null);
    const scout = readScoutFlags(scriptTag, options);
    config.scoutMode = scout.scoutMode;
    config.localeSweep = scout.localeSweep;
    config.localeSweepMode = scout.localeSweepMode;
    config.collectI18n = scout.collectI18n;
    const sweepUnset = options?.localeSweep == null && tag?.getAttribute('data-locale-sweep') == null;
    const i18nUnset = options?.collectI18n == null && tag?.getAttribute('data-collect-i18n') == null;
    if (sweepUnset && (String(config.scoutMode).includes('i18n') || config.profile === 'spa')) {
      config.localeSweep = true;
    }
    if (i18nUnset && (String(config.scoutMode).includes('i18n') || config.profile === 'spa')) {
      config.collectI18n = true;
    }
    return config;
  }
  const LOCALE_SWEEP_RENDER_MS = 650;
  const LOCALE_STORAGE_KEYS = [
    'yt_lang', 'i18n_locale', 'locale', 'language', 'lang', 'selectedLanguage', 'app_locale',
  ];


  /**
   * Tags whose text content is NEVER collected.
   *
   * BUTTON used to be in this list, with the comment «handled separately». It was not handled
   * anywhere: the only separate pass collects `input[placeholder]` and `textarea[placeholder]`.
   * Because the walker rejects a node AND its subtree, every button label on every customer site
   * has been invisible to the product — measured on the polygon on 2026-08-19: 742 candidates, of
   * which 10 carried the role `button` (all of them <a> elements), and «Оставить как есть» /
   * «Удалить версию» from the owner's own section were not in the corpus at all. They showed as
   * Russian on the Hebrew page not because translation failed but because nothing was ever
   * collected to translate.
   *
   * A button's label is the shortest, most-read text on a page. It is collected.
   */
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'IFRAME', 'OBJECT', 'EMBED',
    'TEXTAREA',
  ]);

  /** INPUT carries its text in attributes, never as a child node — collected by the attribute pass. */
  const ATTRIBUTE_TEXT_TAGS = new Set(['INPUT']);

  // ── Scan banner ─────────────────────────────────────────────────────────
  /**
   * The only thing a scan session ever shows a human.
   *
   * A scan opens the owner's own site in a separate window and then walks it,
   * page by page, on its own. Until now that window said NOTHING: the owner
   * watched his site click through itself with no explanation and no reason not
   * to close it — and closing it kills the scan, which the waiting stage can
   * only report as "nobody served the session".
   *
   * The collector skips this banner and the gender widget explicitly when
   * it walks open shadow roots. That matters more than it looks: the walk runs on the
   * same page view, and a banner in the light DOM would be collected as the
   * customer's own text and translated back onto their site.
   */
  const SCAN_BANNER_LABELS = {
    en: { title: 'Scanning your site', hint: 'Do not close this window', page: 'Page', done: 'Done — you can close this window' },
    ru: { title: 'Идёт сканирование сайта', hint: 'Не закрывайте это окно', page: 'Страница', done: 'Готово — окно можно закрыть' },
    uk: { title: 'Триває сканування сайту', hint: 'Не закривайте це вікно', page: 'Сторінка', done: 'Готово — вікно можна закрити' },
    be: { title: 'Ідзе сканаванне сайта', hint: 'Не закрывайце гэта акно', page: 'Старонка', done: 'Гатова — акно можна закрыць' },
    bg: { title: 'Сканиране на сайта', hint: 'Не затваряйте този прозорец', page: 'Страница', done: 'Готово — можете да затворите прозореца' },
    sr: { title: 'Скенирање сајта у току', hint: 'Не затварајте овај прозор', page: 'Страница', done: 'Готово — можете затворити прозор' },
    hr: { title: 'Skeniranje stranice u tijeku', hint: 'Ne zatvarajte ovaj prozor', page: 'Stranica', done: 'Gotovo — možete zatvoriti prozor' },
    sl: { title: 'Poteka pregled strani', hint: 'Ne zapirajte tega okna', page: 'Stran', done: 'Končano — okno lahko zaprete' },
    pl: { title: 'Trwa skanowanie strony', hint: 'Nie zamykaj tego okna', page: 'Strona', done: 'Gotowe — możesz zamknąć okno' },
    cs: { title: 'Probíhá skenování webu', hint: 'Nezavírejte toto okno', page: 'Stránka', done: 'Hotovo — okno můžete zavřít' },
    sk: { title: 'Prebieha skenovanie webu', hint: 'Nezatvárajte toto okno', page: 'Stránka', done: 'Hotovo — okno môžete zavrieť' },
    he: { title: 'סורקים את האתר', hint: 'אל תסגרו את החלון הזה', page: 'עמוד', done: 'הסתיים — אפשר לסגור את החלון' },
    ar: { title: 'يتم فحص الموقع', hint: 'لا تغلق هذه النافذة', page: 'صفحة', done: 'تم — يمكنك إغلاق النافذة' },
    fa: { title: 'در حال اسکن سایت', hint: 'این پنجره را نبندید', page: 'صفحه', done: 'تمام شد — می‌توانید پنجره را ببندید' },
    es: { title: 'Analizando el sitio', hint: 'No cierres esta ventana', page: 'Página', done: 'Listo — puedes cerrar la ventana' },
    pt: { title: 'Analisando o site', hint: 'Não feche esta janela', page: 'Página', done: 'Pronto — pode fechar a janela' },
    fr: { title: 'Analyse du site en cours', hint: 'Ne fermez pas cette fenêtre', page: 'Page', done: 'Terminé — vous pouvez fermer la fenêtre' },
    it: { title: 'Scansione del sito in corso', hint: 'Non chiudere questa finestra', page: 'Pagina', done: 'Fatto — puoi chiudere la finestra' },
    ro: { title: 'Se scanează site-ul', hint: 'Nu închideți această fereastră', page: 'Pagina', done: 'Gata — puteți închide fereastra' },
    ca: { title: 'Analitzant el lloc', hint: 'No tanquis aquesta finestra', page: 'Pàgina', done: 'Fet — pots tancar la finestra' },
    de: { title: 'Website wird gescannt', hint: 'Dieses Fenster nicht schließen', page: 'Seite', done: 'Fertig — Fenster kann geschlossen werden' },
    nl: { title: 'De site wordt gescand', hint: 'Sluit dit venster niet', page: 'Pagina', done: 'Klaar — je kunt het venster sluiten' },
    sv: { title: 'Webbplatsen skannas', hint: 'Stäng inte det här fönstret', page: 'Sida', done: 'Klart — du kan stänga fönstret' },
    da: { title: 'Siden scannes', hint: 'Luk ikke dette vindue', page: 'Side', done: 'Færdig — du kan lukke vinduet' },
    no: { title: 'Nettstedet skannes', hint: 'Ikke lukk dette vinduet', page: 'Side', done: 'Ferdig — du kan lukke vinduet' },
    fi: { title: 'Sivustoa tutkitaan', hint: 'Älä sulje tätä ikkunaa', page: 'Sivu', done: 'Valmis — voit sulkea ikkunan' },
    et: { title: 'Saiti skannitakse', hint: 'Ärge sulgege seda akent', page: 'Leht', done: 'Valmis — akna võib sulgeda' },
    lv: { title: 'Notiek vietnes skenēšana', hint: 'Neaizveriet šo logu', page: 'Lapa', done: 'Gatavs — logu var aizvērt' },
    lt: { title: 'Vyksta svetainės nuskaitymas', hint: 'Neuždarykite šio lango', page: 'Puslapis', done: 'Baigta — langą galite uždaryti' },
    el: { title: 'Σάρωση του ιστότοπου', hint: 'Μην κλείσετε αυτό το παράθυρο', page: 'Σελίδα', done: 'Έτοιμο — μπορείτε να κλείσετε το παράθυρο' },
    hu: { title: 'A webhely beolvasása folyik', hint: 'Ne zárja be ezt az ablakot', page: 'Oldal', done: 'Kész — bezárhatja az ablakot' },
    tr: { title: 'Site taranıyor', hint: 'Bu pencereyi kapatmayın', page: 'Sayfa', done: 'Bitti — pencereyi kapatabilirsiniz' },
    hi: { title: 'साइट स्कैन हो रही है', hint: 'यह विंडो बंद न करें', page: 'पृष्ठ', done: 'हो गया — विंडो बंद कर सकते हैं' },
    id: { title: 'Situs sedang dipindai', hint: 'Jangan tutup jendela ini', page: 'Halaman', done: 'Selesai — jendela boleh ditutup' },
    vi: { title: 'Đang quét trang web', hint: 'Đừng đóng cửa sổ này', page: 'Trang', done: 'Xong — bạn có thể đóng cửa sổ' },
    th: { title: 'กำลังสแกนเว็บไซต์', hint: 'อย่าปิดหน้าต่างนี้', page: 'หน้า', done: 'เสร็จแล้ว — ปิดหน้าต่างได้' },
    ja: { title: 'サイトをスキャン中', hint: 'このウィンドウを閉じないでください', page: 'ページ', done: '完了 — ウィンドウを閉じられます' },
    ko: { title: '사이트를 검사하는 중', hint: '이 창을 닫지 마세요', page: '페이지', done: '완료 — 창을 닫아도 됩니다' },
    zh: { title: '正在扫描网站', hint: '请不要关闭此窗口', page: '页面', done: '完成 — 可以关闭窗口' },
  };

  /** Own copy, not GENDER_RTL_LANGS: this table is read at the top of the file. */
  const SCAN_BANNER_RTL = new Set(['he', 'ar', 'fa', 'ur']);

  const _scanBanner = { host: null, title: null, count: null, hint: null, lang: 'en' };

  function _scanBannerLabels(lang) {
    const key = String(lang || '').toLowerCase().split(/[-_]/)[0];
    return SCAN_BANNER_LABELS[key] || SCAN_BANNER_LABELS.en;
  }

  function _mountScanBanner(lang) {
    if (typeof document === 'undefined' || _scanBanner.host) return;
    _scanBanner.lang = lang || 'en';
    const build = () => {
      if (_scanBanner.host || !document.body) return;
      const labels = _scanBannerLabels(_scanBanner.lang);
      const rtl = SCAN_BANNER_RTL.has(String(_scanBanner.lang || '').toLowerCase().split(/[-_]/)[0]);
      const host = document.createElement('div');
      host.id = 'ytng-scan-banner-host';
      host.setAttribute('data-ytng-ui', 'scan-banner');
      document.body.appendChild(host);
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = [
        '<style>',
        '.bar{position:fixed;top:0;left:0;right:0;z-index:2147483646;display:flex;align-items:center;',
        'justify-content:center;gap:14px;flex-wrap:wrap;padding:10px 16px;',
        'background:#0f1a17;color:#eaf3f0;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;',
        'box-shadow:0 2px 14px rgba(0,0,0,.35);border-bottom:1px solid rgba(16,187,130,.45)}',
        '.dot{width:8px;height:8px;border-radius:50%;background:#10bb82;animation:ytngpulse 1.1s ease-in-out infinite}',
        '@keyframes ytngpulse{0%,100%{opacity:.25}50%{opacity:1}}',
        '@media (prefers-reduced-motion:reduce){.dot{animation:none;opacity:1}}',
        '.hint{color:#f0c95a}.count{color:#8fb3ab;font-weight:500}',
        '.bar.done{background:#0d1f18;border-bottom-color:rgba(16,187,130,.8)}',
        '.bar.done .dot{animation:none;opacity:1}',
        '</style>',
        '<div class="bar" dir="' + (rtl ? 'rtl' : 'ltr') + '" role="status" aria-live="polite">',
        '<span class="dot"></span>',
        '<span class="title"></span>',
        '<span class="count"></span>',
        '<span class="hint"></span>',
        '</div>',
      ].join('');
      const bar = shadow.querySelector('.bar');
      _scanBanner.host = host;
      _scanBanner.bar = bar;
      _scanBanner.title = shadow.querySelector('.title');
      _scanBanner.count = shadow.querySelector('.count');
      _scanBanner.hint = shadow.querySelector('.hint');
      _scanBanner.title.textContent = labels.title;
      _scanBanner.hint.textContent = labels.hint;
    };
    if (document.body) build();
    else document.addEventListener('DOMContentLoaded', build, { once: true });
  }

  function _updateScanBanner(pages, total) {
    if (!_scanBanner.count) return;
    const labels = _scanBannerLabels(_scanBanner.lang);
    _scanBanner.count.textContent = total
      ? labels.page + ' ' + pages + ' / ' + total
      : labels.page + ' ' + pages;
  }

  function _finishScanBanner() {
    if (!_scanBanner.title) return;
    const labels = _scanBannerLabels(_scanBanner.lang);
    _scanBanner.title.textContent = labels.done;
    _scanBanner.hint.textContent = '';
    if (_scanBanner.bar) _scanBanner.bar.className = 'bar done';
  }

  // Semantic HTML5 landmark roles → section type
  const LANDMARK_MAP = {
    banner:      'header',
    navigation:  'navigation',
    main:        'main',
    complementary: 'sidebar',
    contentinfo: 'footer',
    form:        'form',
    search:      'search',
    region:      'section'
  };

  // CSS class keywords → semantic section type
  const CLASS_SECTION_MAP = [
    [/hero|jumbotron|masthead|splash/i,      'hero'],
    [/nav|navbar|navigation|menu|topbar/i,   'navigation'],
    [/header|site-header|page-header/i,      'header'],
    [/footer|site-footer|page-footer/i,      'footer'],
    [/pric|plan|tier|billing|subscribe/i,    'pricing'],
    [/feature|benefit|why|advantage/i,       'features'],
    [/testimonial|review|trust|social-proof/i, 'testimonials'],
    [/faq|accordion|question|answer/i,       'faq'],
    [/cta|call-to-action|action-block/i,     'cta'],
    [/about|team|story|mission/i,            'about'],
    [/contact|reach-us|get-in-touch/i,       'contact'],
    [/blog|post|article|news/i,              'blog'],
    [/product|item|catalog|card/i,           'product_card'],
    [/modal|dialog|popup|overlay/i,          'modal'],
    [/toast|snack|notification|alert/i,      'notification'],
    [/error|warning|success|info-message/i,  'system_message'],
    [/form|checkout|payment|register/i,      'form'],
    [/banner|promo|announcement/i,           'banner'],
  ];

  // ─── Метка с адресом ────────────────────────────────────────────────────────

  /**
   * Каталог номеров типов объектов страницы.
   *
   * ПОЧЕМУ отдельная замороженная таблица, а не порядок ключей в LANDMARK_MAP /
   * CLASS_SECTION_MAP: номер уезжает в метку, которая остаётся на чужой странице между
   * прогонами. Если типы перенумеровать, метки прошлых прогонов начнут указывать в чужие
   * объекты — адрес, который врёт, хуже отсутствующего. Поэтому номер присваивается ОДИН
   * РАЗ и больше не меняется: новый тип получает следующий свободный номер, освободившийся
   * номер не переиспользуется.
   *
   * Неизвестный тип — 0. Сторож scripts/ytng-mark-address-contract.test.mjs падает, если в
   * LANDMARK_MAP или CLASS_SECTION_MAP появился тип, которого здесь нет.
   */
  const SECTION_TYPE_IDS = Object.freeze({
    header: 1,
    footer: 2,
    navigation: 3,
    hero: 4,
    pricing: 5,
    features: 6,
    testimonials: 7,
    faq: 8,
    cta: 9,
    about: 10,
    contact: 11,
    blog: 12,
    product_card: 13,
    modal: 14,
    notification: 15,
    system_message: 16,
    banner: 17,
    form: 18,
    search: 19,
    section: 20,
    main: 21,
    sidebar: 22,
    page: 23,
  });

  /** Обратная таблица — чтобы разобранный адрес снова назывался словом, а не числом. */
  const SECTION_TYPE_BY_ID = Object.freeze(
    Object.keys(SECTION_TYPE_IDS).reduce((acc, name) => {
      acc[SECTION_TYPE_IDS[name]] = name;
      return acc;
    }, {}),
  );

  function sectionTypeId(type) {
    return SECTION_TYPE_IDS[type] || 0;
  }

  // for_ytng_<номер типа>_<место>_<вхождение>_<хеш>  — собрали, работа нужна
  // by_ytng_<номер типа>_<место>_<вхождение>_<хеш>   — текст положили МЫ (с 06.10.2026
  //   только гендерный проход: форма рода на месте текста, который сайт показывает сам)
  //
  // Состояния выписаны целиком, а не как `(for|by)_ytng_`: сторож
  // scripts/snippet-symbols-contract.test.mjs ищет вызовы наших хелперов по образцу
  // «не-словесный символ, подчёркивание, имя, скобка» и на сокращённой записи видел в
  // регулярке несуществующую функцию _ytng_(). Здесь дешевле не создавать ему ложный след.
  const YTNG_MARK_RE = /^(for_ytng|by_ytng)_(\d+)_(\d+)_(\d+)_([0-9a-f]{8})$/;

  function _markNumber(value) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /** Собрать значение атрибута data-ytng. */
  function buildYtngMark({ state, typeId, place, occurrence, hash }) {
    const prefix = state === 'by' || state === 'by_ytng' ? 'by_ytng' : 'for_ytng';
    // Хеш всегда восьмизначный шестнадцатеричный — такой отдаёт hashText. Всё остальное
    // подменяем нулями, чтобы метка осталась разбираемой даже при кривом вызове.
    const sig = /^[0-9a-f]{8}$/.test(String(hash == null ? '' : hash)) ? String(hash) : '00000000';
    return `${prefix}_${_markNumber(typeId)}_${_markNumber(place)}_${_markNumber(occurrence)}_${sig}`;
  }

  /**
   * Разобрать значение data-ytng.
   *
   * На мусоре возвращает null и НИЧЕГО не бросает: data-ytng может оказаться чужим
   * атрибутом на чужой странице, и это не повод ронять снипет у клиента.
   */
  function parseYtngMark(value) {
    const m = YTNG_MARK_RE.exec(String(value == null ? '' : value));
    if (!m) return null;
    const typeId = Number(m[2]);
    return {
      state: m[1] === 'by_ytng' ? 'by' : 'for',
      typeId,
      sectionType: SECTION_TYPE_BY_ID[typeId] || null,
      place: Number(m[3]),
      occurrence: Number(m[4]),
      hash: m[5],
    };
  }

  /**
   * Собственный текст элемента — без текста вложенных элементов.
   *
   * Один источник и для сборщика, и для доставщика: метка сравнивается ИМЕННО с этим
   * текстом, поэтому обе стороны обязаны считать его одинаково — иначе метка не совпадёт
   * никогда и пропуск не сработает ни разу.
   */
  function _elementDirectText(el) {
    if (!el || !el.childNodes) return '';
    return Array.from(el.childNodes)
      .filter(n => n.nodeType === Node.TEXT_NODE)
      .map(n => n.textContent.trim())
      .join(' ')
      .trim();
  }

  /**
   * Собственные текстовые куски элемента — по одному на текстовый узел.
   *
   * ЗАЧЕМ ОТДЕЛЬНО ОТ `_elementDirectText`. Склейка узлов в одну строку теряет
   * слово, вокруг которого стоит любой инлайновый тег, и это обычная вёрстка:
   *
   *     <p>Каждый на <b>своём</b> ключе.</p>
   *
   * Склейка даёт «Каждый на ключе.» — предложение, которого на странице нет.
   * Писатель получает его как целое, переписывает, и слово исчезает навсегда.
   *
   * Вторая половина той же беды — доставка в источник и гендерный проход.
   * Оба адресуют ТЕКСТОВЫЙ УЗЕЛ по хешу его текста (data-ytng-parts). Склеенной
   * строки среди узлов нет, поэтому перевод такого абзаца не находил себе
   * места: слово в теге переводилось, остальное оставалось как было.
   *
   * Поэтому единица сбора — узел, ровно как единица доставки. Разметка при
   * этом цела: мы не трогаем структуру, а кладём текст обратно в тот же узел.
   *
   * Найдено владельцем на живом сайте 05.09.2026.
   */
  function _elementOwnTextChunks(el) {
    if (!el || !el.childNodes) return [];
    const out = [];
    const nodes = Array.from(el.childNodes);
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (!n || n.nodeType !== Node.TEXT_NODE) continue;
      const text = String(n.textContent == null ? '' : n.textContent).trim();
      if (!text) continue;
      out.push({ text, nodeIndex: i });
    }
    return out;
  }

  /**
   * Предложение целиком — контекст для куска, вырванного разметкой.
   *
   * Кусок «Каждый на » сам по себе непереводим: без остального предложения
   * модель не знает ни рода, ни числа, ни о чём речь. Полный текст блока едет
   * рядом с куском и служит ТОЛЬКО контекстом — переводится и доставляется
   * по-прежнему кусок.
   */
  function _blockText(el, ctx) {
    // Видимый элемент — только видимый текст блока (скрытый span внутри не
    // контекст); скрытый целиком — весь текст, он и так помечен hidden_on_page.
    if (ctx && !_hiddenOnPage(el, ctx)) return _visibleText(el, ctx, 600);
    const text = String((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
    return text.length > 600 ? text.slice(0, 600) : text;
  }

  /**
   * Переставить метку на элементе, сохранив адрес.
   *
   * Адрес (тип/место/вхождение) знает только сборщик — он один ходит по секциям и считает
   * вхождения. Доставщик его не выдумывает и не теряет: читает стоящую метку и переписывает
   * ровно состояние и хеш. Один вход для всех, кто кладёт текст на страницу — тело, placeholder,
   * head, гендерный проход, наблюдатель за SPA — иначе половина мест снова окажется без метки.
   */
  /**
   * Отметка «этот атрибут положили мы»: data-ytng-attrs="aria-label:<хеш>;title:<хеш>".
   * Ставила её доставка в браузере, удалённая 06.10.2026; сборщик по-прежнему
   * читает её (страница, на которой она ещё стоит, не отдаёт наш текст как авторский).
   */
  /**
   * Открытые shadow-корни веб-компонентов. Обход по document.body через них не проходит:
   * текст внутри <promo-banner> или компонента дизайн-системы не собирался и не доставлялся
   * вовсе (стенд «любой сайт»: половина текста страницы). Закрытые корни (mode: 'closed')
   * недоступны никому снаружи — их не видим и мы.
   */
  function _openShadowRoots(root) {
    const out = [];
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    for (const el of root.querySelectorAll('*')) {
      if (!el.shadowRoot) continue;
      // Skip only our own controls, including nested roots. Customer web
      // components and customer copy with the same wording stay eligible.
      if (el.getAttribute('data-ytng-ui') === 'scan-banner' || el.getAttribute('data-ytng-widget') === 'gender') continue;
      out.push(el.shadowRoot, ..._openShadowRoots(el.shadowRoot));
    }
    return out;
  }

  function _isOurAttr(element, attr, value) {
    const marks = String((element && element.getAttribute && element.getAttribute('data-ytng-attrs')) || '');
    return marks.split(';').includes(attr + ':' + hashText(String(value).trim()));
  }

  function _restampMark(element, state, text) {
    if (!element || typeof element.setAttribute !== 'function') return;
    try {
      const prior = parseYtngMark(element.getAttribute('data-ytng'));
      element.setAttribute('data-ytng', buildYtngMark({
        state,
        typeId: prior ? prior.typeId : 0,
        place: prior ? prior.place : 0,
        occurrence: prior ? prior.occurrence : 0,
        hash: hashText(text),
      }));
    } catch (_) {}
  }

  /**
   * Это наш собственный вывод, лежащий на странице прямо сейчас?
   *
   * ПОЧЕМУ только состояние `by`: `by_ytng` значит «доставлено», а `for_ytng` — «собрали, работа
   * нужна». Второе это след СБОРА, и глушить по нему сбор нельзя. За ОДИН показ страницы сборщик
   * проходит по одному и тому же DOM несколько раз — первичный сбор в exploreOnce, обход
   * маршрутов SPA и прогон локалей идут через history.pushState, перезагрузки нет, узлы и метки
   * живы, — и каждый проход пишет СВОИ ключи (в ключ входит pathname, в прогоне локалей ещё и
   * локаль). Пропуск по своему же следу обнулял второй и третий проход: замер на живом снипете
   * давал 3 текста на первом проходе и 0 на остальных.
   *
   * ПОЧЕМУ эта проверка сильнее forceRefresh и стоит выше него: forceRefresh значит «перечитай
   * сайт с нуля», а не «собери то, что мы сами положили». Наш вывод не становится авторским
   * текстом от того, что сессия читает заново.
   */
  function _isOurOutput(element, text) {
    if (!element || typeof element.getAttribute !== 'function') return false;
    const mark = parseYtngMark(element.getAttribute('data-ytng'));
    return !!mark && mark.state === 'by' && mark.hash === hashText(text);
  }

  /**
   * Пометить элемент, в чей текстовый узел мы только что положили свой текст.
   *
   * ПОЧЕМУ элемент с НЕСКОЛЬКИМИ собственными текстами не метим: метка описывает один текст —
   * собственный текст элемента целиком. Подстановка же идёт по одному текстовому узлу, а бандл
   * адресуется хешем текста с общесайтовым дедупом, поэтому в абзаце
   * `<p>Сохранить <b>деньги</b> сегодня навсегда</p>` может замениться только «Сохранить» —
   * совпадением с чужим заголовком. Метка с хешем смеси «наш перевод + авторский хвост» сказала
   * бы «сделано» про наполовину непереведённый абзац, и авторский хвост не был бы собран больше
   * никогда. Не помечаем — элемент остаётся в сборе. Лишний сбор безопасен, потеря текста нет.
   */
  function _markPlacedTextNode(node) {
    const host = node && node.parentElement;
    if (!host) return;
    const placed = String(node.textContent == null ? '' : node.textContent).trim();
    const own = _elementDirectText(host);
    if (own === placed) {
      _restampMark(host, 'by', own);
      return;
    }
    /**
     * Элемент, чей текст разорван разметкой, метится ПОКУСКОВО.
     *
     * Одной метки тут не хватает: она описывает один текст, а их несколько, и
     * хеш смеси «наш перевод + авторский хвост» сказал бы «сделано» про
     * наполовину непереведённый абзац. Поэтому рядом с меткой лежит список
     * хешей тех кусков, которые МЫ положили. Сбор по нему пропускает наш
     * перевод и продолжает брать авторский хвост — иначе следующий скан
     * собрал бы наш же вывод как исходник (ловушка отравления переводом).
     */
    if (!placed) return;
    try {
      const prior = String(host.getAttribute('data-ytng-parts') || '')
        .split(',').map(s => s.trim()).filter(Boolean);
      const sig = hashText(placed);
      if (!prior.includes(sig)) prior.push(sig);
      // Список не растёт бесконечно: держим последние сорок кусков блока.
      host.setAttribute('data-ytng-parts', prior.slice(-40).join(','));
    } catch (_) {}
  }

  /** Этот кусок мы сюда и положили? Признак — список доставленных хешей на элементе. */
  function _isOurPlacedChunk(el, text) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    try {
      const parts = String(el.getAttribute('data-ytng-parts') || '');
      if (!parts) return false;
      return parts.split(',').map(s => s.trim()).includes(hashText(text));
    } catch (_) {
      return false;
    }
  }

  // Protection patterns — text matching these is never collected
  const PROTECTION_PATTERNS = [
    /^[A-Za-z0-9_\-]{32,}$/,                   // long tokens / API keys
    /^(sk-|pk_|rk_|Bearer |ghp_|xox[baprs]-)/i,
    /\{\{.*?\}\}/,                               // {{template placeholders}}
    /^\$\{.*\}$/,                                // ${JS template literals}
    /^[a-z0-9_]+(\.[a-z0-9_]+){2,}$/i,          // i18n keys: ns.section.key
    /^[A-Z][A-Z0-9_]{2,}$/,                     // ALL_CAPS env vars
    /^\d+(\.\d+)?(%|px|em|rem|vh|vw)?$/,        // numbers / CSS values
    /^https?:\/\//,                              // URLs
    /^[a-f0-9]{32,}$/i,                         // hashes
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUIDs
    /^[\w.+\-]+@[\w\-]+\.[a-z]{2,}$/i,          // emails
    /^(\+?[\d\s\-(). ]{7,20})$/,                // phone numbers
    /^[<>{}[\]|\\^`]/,                          // code / markup fragments
    /^\s*$/,                                    // whitespace only
  ];

  // Text role inference from element context
  function inferTextRole(el, sectionType) {
    const tag = el.tagName;
    const cls = (el.className || '').toLowerCase();
    const ariaLabel = (el.getAttribute('aria-label') || '').toLowerCase();

    if (tag === 'TITLE') return 'seo_title';
    if (tag === 'META') return 'seo_description';
    if (tag === 'H1') return 'title';
    if (/^H[2-4]$/.test(tag)) return 'description';
    if (tag === 'BUTTON' || el.getAttribute('role') === 'button') return 'button';
    if (tag === 'A' && !el.querySelector('img')) return 'button';
    if (/error|err-msg|invalid/i.test(cls + ariaLabel)) return 'error';
    if (/toast|snack|notify/i.test(cls + ariaLabel)) return 'toast';
    if (/placeholder/.test(cls)) return 'placeholder';
    if (/banner|promo|announce/i.test(cls)) return 'banner';
    if (/legal|terms|privacy|gdpr/i.test(cls + sectionType)) return 'legal';
    if (/price|amount|cost/i.test(cls)) return 'unknown'; // protect pricing numbers
    return 'description';
  }

  // ─── Protection ─────────────────────────────────────────────────────────────

  function isProtected(text) {
    if (!text) return true;
    const t = text.trim();
    if (t.length < 2 || t.length > 3000) return true;
    return PROTECTION_PATTERNS.some(p => p.test(t));
  }

  // ─── Signature ──────────────────────────────────────────────────────────────

  function hashText(str) {
    // FNV-1a 32-bit — fast, no crypto needed, good distribution
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function getSignature(text, contextKey) {
    return hashText(text.trim() + '|' + contextKey);
  }

  function loadSignatureCache() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_PREFIX + 'sigs') || '{}');
    } catch (_) { return {}; }
  }

  function saveSignatureCache(cache) {
    try {
      localStorage.setItem(STORAGE_PREFIX + 'sigs', JSON.stringify(cache));
    } catch (_) {}
  }

  // Returns: 'new' | 'current' | 'stale'
  function checkSignature(text, contextKey, cache) {
    const sig = getSignature(text, contextKey);
    const prev = cache[contextKey];
    if (!prev) return { status: 'new', sig };
    if (prev === sig) return { status: 'current', sig };
    return { status: 'stale', sig };
  }

  // ─── Language Detection (lightweight heuristic) ─────────────────────────────

  // Hebrew unicode block: U+0590–U+05FF
  const HE_RE = /[֐-׿]/;
  // Cyrillic: U+0400–U+04FF
  const RU_RE = /[Ѐ-ӿ]/;
  // Arabic: U+0600–U+06FF
  const AR_RE = /[؀-ۿ]/;

  function detectLanguage(text) {
    if (HE_RE.test(text)) return 'he';
    if (RU_RE.test(text)) return 'ru';
    if (AR_RE.test(text)) return 'ar';
    // Default: assume base language (will be overridden by config)
    return null; // null = base language
  }

  // ─── DOM Traversal & Section Detection ──────────────────────────────────────

  function getSectionType(el) {
    // 1. aria-label / role
    const role = el.getAttribute('role') || el.getAttribute('aria-roledescription') || '';
    if (LANDMARK_MAP[role]) return LANDMARK_MAP[role];

    // 2. semantic HTML5 element
    const tag = el.tagName.toLowerCase();
    const semanticTags = { header: 'header', footer: 'footer', nav: 'navigation', main: 'main', aside: 'sidebar', form: 'form' };
    if (semanticTags[tag]) return semanticTags[tag];

    // 3. CSS class heuristics
    const cls = (el.className || '').toString();
    for (const [pattern, type] of CLASS_SECTION_MAP) {
      if (pattern.test(cls)) return type;
    }

    // 4. ID heuristics
    const id = (el.id || '').toLowerCase();
    for (const [pattern, type] of CLASS_SECTION_MAP) {
      if (pattern.test(id)) return type;
    }

    return null;
  }

  function findParentSection(el) {
    let current = el.parentElement;
    let depth = 0;
    while (current && current !== document.body && depth < 12) {
      const type = getSectionType(current);
      if (type) return { element: current, type, depth };
      current = current.parentElement;
      depth++;
    }
    return { element: document.body, type: 'page', depth };
  }

  // Returns visual order index of element among all sections
  const _sectionOrderCache = new WeakMap();
  function getSectionOrder(sectionEl) {
    if (_sectionOrderCache.has(sectionEl)) return _sectionOrderCache.get(sectionEl);
    const allSections = document.querySelectorAll('section, article, header, footer, nav, main, aside, [class*="section"], [class*="block"], [class*="hero"]');
    let order = 0;
    for (let i = 0; i < allSections.length; i++) {
      if (allSections[i] === sectionEl || allSections[i].contains(sectionEl)) {
        order = i;
        break;
      }
    }
    _sectionOrderCache.set(sectionEl, order);
    return order;
  }

  function isAboveFold(el) {
    try {
      const rect = el.getBoundingClientRect();
      return rect.top < window.innerHeight;
    } catch (_) { return false; }
  }

  /**
   * ⛔ СКРЫТ ЛИ ТЕКСТ НА СТРАНИЦЕ (защита от инъекций, PR4, 12.10.2026).
   *
   * Посетитель скрытого текста не видит, а модель видит его наравне со всем
   * остальным — обычный способ подсунуть ИИ команду. Скрытый текст по-прежнему
   * собирается (подписи для экранного диктора, меню, вкладки законны и их надо
   * переводить); сервер лишь удерживает скрытый текст с командой для ИИ или
   * со ссылкой/контактом (services/security/hiddenTextScreen.mjs). Здесь —
   * только признак `hidden_on_page`, по ВЫЧИСЛЕННОМУ стилю, а не по атрибуту
   * style: классы сайта (sr-only, .hidden) прячут текст чаще, чем инлайн-стиль.
   *
   * Скрыт, если сам элемент или его предок (и через границу shadow DOM):
   * aria-hidden="true", атрибут hidden, display:none, opacity:0, clip
   * rect(0…)/clip-path, схлопывающий в ноль; или сам элемент: visibility
   * hidden/collapse, font-size 0, text-indent ≤ −999px, размер не больше
   * 1×1 px (приём sr-only), целиком за началом документа (left/top −9999px).
   * Ошибка вычисления — «не скрыт»: признак лишь взвешивается сервером.
   */
  /**
   * Аудит 08.11.2026 (hidden-text): приёмы обхода признака, которые проходили
   * как «видимый текст» — opacity 0.01, color: transparent или цвет текста =
   * цвету фона, left:100vw (проверялся только левый/верхний край), предок
   * height:0; overflow:hidden, font-size 1px. Теперь: прозрачность < 0.05,
   * прозрачный или сливающийся с фоном цвет, выход за ЛЮБОЙ край документа,
   * обрезка предком (overflow hidden/clip с нулевым прямоугольником или
   * элемент целиком вне прямоугольника предка), кегль < 4px.
   *
   * html и body обрезающими предками не считаются: баннер согласия ставит
   * body{overflow:hidden} на время показа, и весь текст ниже сгиба стал бы
   * «скрытым» — а с телефоном в подвале ещё и удержанным.
   */
  const HIDDEN_CLIP_RE = /rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/i;
  const HIDDEN_CLIP_PATH_RE = /inset\(\s*(?:50|100)%|circle\(\s*0(?:px|%)?[\s)]|polygon\(\s*0(?:px)?\s+0(?:px)?\s*\)/i;
  const HIDDEN_OPACITY_BELOW = 0.05;
  const HIDDEN_FONT_PX_BELOW = 4;
  const CLIPPING_OVERFLOW = { hidden: true, clip: true };
  function _hidingContext() {
    let rtl = false;
    try { rtl = window.getComputedStyle(document.documentElement).direction === 'rtl'; } catch (_) {}
    return { cache: new WeakMap(), own: new WeakMap(), rtl };
  }
  function _clipsSubtree(el, cs) {
    const clipX = CLIPPING_OVERFLOW[cs.overflowX] === true;
    const clipY = CLIPPING_OVERFLOW[cs.overflowY] === true;
    if (!clipX && !clipY) return false;
    const rect = el.getBoundingClientRect();
    return (clipX && rect.width <= 0) || (clipY && rect.height <= 0);
  }
  function _hidesSubtree(el, ctx) {
    if (ctx.cache.has(el)) return ctx.cache.get(el);
    let hides = false;
    try {
      if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) {
        hides = true;
      } else {
        const cs = window.getComputedStyle(el);
        hides = cs.display === 'none'
          || parseFloat(cs.opacity) < HIDDEN_OPACITY_BELOW
          || cs.contentVisibility === 'hidden'
          || HIDDEN_CLIP_RE.test(cs.clip || '')
          || HIDDEN_CLIP_PATH_RE.test(cs.clipPath || '')
          || (el !== document.body && el !== document.documentElement && _clipsSubtree(el, cs));
      }
    } catch (_) { hides = false; }
    ctx.cache.set(el, hides);
    return hides;
  }
  function _parentAcrossShadow(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode ? el.getRootNode() : null;
    return root && root.host ? root.host : null;
  }
  /** rgb()/rgba() вычисленного стиля → [r, g, b, a]; иное (color(), oklch()) — null: «не знаем». */
  function _parseRgba(value) {
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(String(value || '').trim());
    if (!m) return null;
    let a = 1;
    if (m[4] != null) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return [Math.round(parseFloat(m[1])), Math.round(parseFloat(m[2])), Math.round(parseFloat(m[3])), a];
  }
  /** Первый непрозрачный фон за элементом (по предкам); картинка/градиент — null: сравнивать не с чем. */
  function _effectiveBackground(el) {
    for (let cur = el; cur && cur.nodeType === 1; cur = _parentAcrossShadow(cur)) {
      const cs = window.getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const bg = _parseRgba(cs.backgroundColor);
      if (bg && bg[3] > 0) return bg;
    }
    // Ни один предок фона не задал: холст документа белый.
    return [255, 255, 255, 1];
  }
  function _colorHidesText(el, cs) {
    const color = _parseRgba(cs.color);
    if (!color) return false;
    if (color[3] === 0) return true;
    if (cs.webkitTextFillColor) {
      const fill = _parseRgba(cs.webkitTextFillColor);
      if (fill && fill[3] === 0) return true;
    }
    if (color[3] < 1) return false;
    const bg = _effectiveBackground(el);
    return Boolean(bg) && bg[0] === color[0] && bg[1] === color[1] && bg[2] === color[2] && bg[3] >= 0.99;
  }
  /** Элемент целиком вне прямоугольника обрезающего предка (overflow hidden/clip по оси). */
  function _clippedByAncestor(el, rect) {
    for (let cur = _parentAcrossShadow(el); cur && cur.nodeType === 1; cur = _parentAcrossShadow(cur)) {
      if (cur === document.body || cur === document.documentElement) break;
      const cs = window.getComputedStyle(cur);
      const clipX = CLIPPING_OVERFLOW[cs.overflowX] === true;
      const clipY = CLIPPING_OVERFLOW[cs.overflowY] === true;
      if (!clipX && !clipY) continue;
      const box = cur.getBoundingClientRect();
      if (clipX && (rect.right <= box.left || rect.left >= box.right)) return true;
      if (clipY && (rect.bottom <= box.top || rect.top >= box.bottom)) return true;
    }
    return false;
  }
  function _hiddenOnPage(el, ctx) {
    if (ctx.own.has(el)) return ctx.own.get(el);
    let hidden = false;
    try {
      hidden = _hiddenOnPageUncached(el, ctx);
    } catch (_) { hidden = false; }
    ctx.own.set(el, hidden);
    return hidden;
  }
  function _hiddenOnPageUncached(el, ctx) {
    for (let cur = el; cur && cur.nodeType === 1; cur = _parentAcrossShadow(cur)) {
      if (_hidesSubtree(cur, ctx)) return true;
    }
    const cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    if (parseFloat(cs.fontSize) < HIDDEN_FONT_PX_BELOW) return true;
    if (parseFloat(cs.textIndent) <= -999) return true;
    if (_colorHidesText(el, cs)) return true;
    if (cs.display === 'contents') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1) return true;
    const sx = window.scrollX || 0;
    const sy = window.scrollY || 0;
    const doc = document.documentElement;
    const viewportWidth = doc.clientWidth || window.innerWidth || 0;
    const docHeight = Math.max(doc.scrollHeight || 0, doc.clientHeight || 0, window.innerHeight || 0);
    // Выше начала документа или ниже его конца (вниз страница прокручивается —
    // конец считается по scrollHeight; position:fixed его не растит).
    if (rect.bottom + sy <= 0) return true;
    if (rect.top + sy >= docHeight) return true;
    // Целиком левее или правее ПЕРВОГО экрана — в любом направлении письма:
    // left:100vw в LTR (приём из аудита) и right:100vw в RTL растят
    // scrollWidth, но посетитель вбок не прокручивает, и сайты режут
    // overflow-x. Карусели и вкладки, которые так лежат законно, остаются
    // работой: «скрыт» сам по себе не удерживает.
    if (rect.right + sx <= 0) return true;
    if (rect.left + sx >= viewportWidth) return true;
    if (_clippedByAncestor(el, rect)) return true;
    return false;
  }

  /**
   * ВИДИМЫЙ текст элемента — текстовые узлы, чей элемент не скрыт (аудит
   * 08.11.2026, hidden-text). Соседи (prev/next), ближайший заголовок и текст
   * блока строились из textContent, куда входят display:none потомки: скрытый
   * span с командой для ИИ ехал подсказкой к видимому соседу, хотя сам был
   * удержан. Скрытый элемент целиком даёт '' — его текст собирается своей
   * строкой с признаком `hidden_on_page`.
   */
  function _visibleText(el, ctx, limit) {
    if (!el || el.nodeType !== 1) return '';
    if (_hiddenOnPage(el, ctx)) return '';
    const parts = [];
    try {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      let total = 0;
      while ((node = walker.nextNode())) {
        const text = String(node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const parent = node.parentElement;
        if (parent && parent !== el && (SKIP_TAGS.has(parent.tagName) || _hiddenOnPage(parent, ctx))) continue;
        parts.push(text);
        total += text.length + 1;
        if (limit && total > limit * 2) break;
      }
    } catch (_) { return ''; }
    const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
    return limit ? joined.slice(0, limit) : joined;
  }

  // ─── Text Extraction ─────────────────────────────────────────────────────────

  /**
   * Extract all collectible text candidates from the DOM.
   * Returns array of candidate objects with full context.
   */
  function extractCandidates(config) {
    const candidates = [];
    const sigCache = loadSignatureCache();
    // Признак скрытости (PR4): кеш предков на один проход сбора.
    const hiding = _hidingContext();
    const url = window.location.href;
    const baseUrl = window.location.origin + window.location.pathname;

    // Distinguish texts that would otherwise share one context key.
    //
    // The key used to end at _buildSelector(node) — a CSS class selector. On any
    // utility-CSS site (Tailwind and friends) every element with the same styling yields
    // the SAME selector, so sibling headings and every card body collapsed onto one key,
    // and dedupeByContextKey then dropped all but the first. Measured on
    // lingua-flow-os.base44.app on 2026-08-09: 105 texts on the page, 33 distinct keys,
    // 72 texts discarded before they were ever sent. A run therefore processed an
    // arbitrary third of the page, and which third depended on DOM traversal order.
    //
    // The ordinal is the discriminator this file already reserved a field for:
    // _getTextNodeIndex was a stub returning 0. It is positional WITHIN a key rather than
    // a full DOM path on purpose — an nth-of-type path shifts for every text below an
    // inserted section, which would re-translate a whole page after one layout edit,
    // while an ordinal only shifts among the elements sharing this exact key.
    const keyOccurrences = new Map();
    const uniqueKey = (base) => {
      const seen = keyOccurrences.get(base) || 0;
      keyOccurrences.set(base, seen + 1);
      return { key: base + '#' + seen, occurrence: seen };
    };

    // ── Meta tags ──
    document.querySelectorAll('title, meta[name], meta[property]').forEach(el => {
      let text = '', fieldName = '';
      if (el.tagName === 'TITLE') {
        text = el.textContent;
        fieldName = 'page_title';
      } else {
        const key = el.getAttribute('name') || el.getAttribute('property') || '';
        const content = el.getAttribute('content') || '';
        const seoKeys = ['description', 'og:title', 'og:description', 'twitter:title', 'twitter:description', 'og:site_name'];
        if (!seoKeys.includes(key.toLowerCase())) return;
        text = content;
        fieldName = key;
      }
      text = text.trim();
      if (!text || isProtected(text)) return;

      // Наш собственный вывод в <head> в работу не берём: <title> и meta подменяет head-проход
      // доставщика, а _applyHeadMeta их ещё и создаёт с нуля. Без этой проверки повторный скан
      // в том же показе страницы — а он бывает всегда, кэш ложится ДО сбора — собрал бы наш
      // перевод заголовка как авторский текст сайта.
      if (_isOurOutput(el, text)) return;

      const contextKey = `${baseUrl}|head|${fieldName}`;
      const { status, sig } = checkSignature(text, contextKey, sigCache);

      candidates.push({
        raw_text: text,
        field_name: fieldName,
        component_name: 'head',
        section_type: 'seo',
        section_order: -1,
        text_role: fieldName.includes('title') ? 'seo_title' : 'seo_description',
        tag: el.tagName.toLowerCase(),
        selector_hint: el.tagName === 'TITLE' ? 'title' : `meta[name="${fieldName}"]`,
        stable_selector: el.tagName === 'TITLE' ? 'title' : `meta[name="${fieldName}"]`,
        dom_path: '',
        text_node_index: 0,
        is_empty_opportunity: false,
        is_above_fold: true,
        context_key: contextKey,
        source_hash: sig,
        signature_status: status,
        // Содержимое meta посетитель на странице не видит — это скрытый текст
        // по определению (аудит 08.11.2026): команда для ИИ в description
        // шла по политике видимого текста. <title> виден во вкладке.
        hidden_on_page: el.tagName !== 'TITLE',
        detected_language: detectLanguage(text) || config.baseLang,
        is_base_language: true
      });
    });

    // ── Body text nodes ── (тело страницы и открытые shadow-корни веб-компонентов)
    const acceptTextElement = {
      acceptNode(node) {
        if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
        if (ATTRIBUTE_TEXT_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
        if (node.getAttribute('aria-hidden') === 'true') return NodeFilter.FILTER_REJECT;
        if (node.style && (node.style.display === 'none' || node.style.visibility === 'hidden')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    };

    let node;
    for (const textRoot of [document.body, ..._openShadowRoots(document.body)]) {
    const walker = document.createTreeWalker(textRoot, NodeFilter.SHOW_ELEMENT, acceptTextElement);
    while ((node = walker.nextNode())) {
      const tag = node.tagName;

      // ── Empty field detection ──
      // An element that SHOULD have text (heading, p, button, label) but is empty
      const shouldHaveText = /^(H[1-6]|P|BUTTON|LABEL|SPAN|LI|TD|TH|CAPTION|FIGCAPTION)$/.test(tag);
      const ownChunks = _elementOwnTextChunks(node);
      // Один кусок — прежний путь целиком (метка, сигнатура, адрес). Несколько —
      // ветка ниже: каждый узел собирается сам, потому что доставка адресует узлы.
      const directText = ownChunks.length === 1 ? ownChunks[0].text : _elementDirectText(node);

      if (shouldHaveText && !directText && !node.querySelector('img, svg, input')) {
        const parentSection = findParentSection(node);
        const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|${parentSection.type}|${tag.toLowerCase()}|empty|${node.className || node.id || ''}`);
        const siblingContext = _getSiblingContext(node, hiding);

        candidates.push({
          raw_text: '',
          field_name: tag.toLowerCase() + '_empty',
          component_name: parentSection.type,
          section_type: parentSection.type,
          section_order: getSectionOrder(parentSection.element),
          text_role: inferTextRole(node, parentSection.type),
          tag: tag.toLowerCase(),
          selector_hint: _buildSelector(node),
          ..._domBindingExtra(node, contextKey, occurrence),
          is_empty_opportunity: true,
          is_above_fold: isAboveFold(node),
          context_key: contextKey,
          source_hash: '00000000',
          signature_status: 'new',
          sibling_context: siblingContext,
          detected_language: config.baseLang,
          is_base_language: true
        });
        continue;
      }

      /**
       * ── Элемент, чей текст разорван инлайновой разметкой ──
       *
       * Каждый собственный текстовый узел собирается ОТДЕЛЬНО и с контекстом
       * всего блока. Метку на элемент не ставим: она описывает один текст, а
       * их здесь несколько — хеш смеси сказал бы «сделано» про наполовину
       * непереведённый абзац (об этом же говорит оговорка в
       * `_markPlacedTextNode`). Такой элемент остаётся в сборе; лишний сбор
       * безопасен, потеря текста нет.
       */
      if (ownChunks.length > 1) {
        const blockText = _blockText(node, hiding);
        const parentSection = findParentSection(node);
        for (const chunk of ownChunks) {
          if (chunk.text.length < 2) continue;
          if (isProtected(chunk.text)) continue;
          // Наш собственный перевод, лежащий в этом куске, исходником не является.
          if (_isOurPlacedChunk(node, chunk.text)) continue;
          const chunkLang = detectLanguage(chunk.text);
          // Чужой язык внутри абзаца — не наш исходник (та же причина, что и в
          // языковой ветке ниже: локаль отдаёт свою копию текста).
          if (chunkLang && chunkLang !== config.baseLang && config.targetLangs.includes(chunkLang)) continue;
          const { key: chunkKey, occurrence: chunkOccurrence } = uniqueKey(
            `${baseUrl}|${parentSection.type}|${tag.toLowerCase()}|${_buildSelector(node)}|node${chunk.nodeIndex}`
          );
          const chunkSig = checkSignature(chunk.text, chunkKey, sigCache);
          if (chunkSig.status === 'current' && !config.forceRefresh) continue;
          candidates.push({
            raw_text: chunk.text,
            field_name: _inferFieldName(node, parentSection.type),
            component_name: parentSection.type,
            section_type: parentSection.type,
            section_order: getSectionOrder(parentSection.element),
            text_role: inferTextRole(node, parentSection.type),
            tag: tag.toLowerCase(),
            selector_hint: _buildSelector(node),
            ..._domBindingExtra(node, chunkKey, chunkOccurrence),
            is_empty_opportunity: false,
            is_above_fold: isAboveFold(node),
            context_key: chunkKey,
            source_hash: chunkSig.sig,
            signature_status: chunkSig.status,
            sibling_context: _getSiblingContext(node, hiding),
            // Предложение целиком: кусок без него непереводим.
            block_text: blockText,
            inline_split: true,
            hidden_on_page: _hiddenOnPage(node, hiding),
            detected_language: config.baseLang,
            is_base_language: true
          });
        }
        continue;
      }

      // ── Regular text elements ──
      if (!directText || directText.length < 2) continue;

      // Check language
      const detectedLang = detectLanguage(directText);
      const isBaseLang = !detectedLang || detectedLang === config.baseLang;
      const isTargetLang = config.targetLangs.includes(detectedLang);

      // If it's a target language slot — record position but not content
      if (!config.activeLocale && isTargetLang && !isBaseLang) {
        const parentSection = findParentSection(node);
        const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|${parentSection.type}|${tag.toLowerCase()}|${detectedLang}|${_buildSelector(node)}`);
        candidates.push({
          raw_text: directText,
          field_name: tag.toLowerCase(),
          component_name: parentSection.type,
          section_type: parentSection.type,
          section_order: getSectionOrder(parentSection.element),
          text_role: inferTextRole(node, parentSection.type),
          tag: tag.toLowerCase(),
          selector_hint: _buildSelector(node),
          ..._domBindingExtra(node, contextKey, occurrence),
          is_empty_opportunity: false,
          is_above_fold: isAboveFold(node),
          context_key: contextKey,
          source_hash: hashText(directText),
          signature_status: 'current',
          detected_language: detectedLang,
          is_base_language: false,
          is_translation_slot: true  // mark: this is a target-language position
        });
        continue;
      }

      // Skip non-base, non-target languages (unknown languages pass through for review)
      if (isProtected(directText)) continue;

      /**
       * Какие элементы собираем. Раньше — только перечисленные теги, а DIV/SPAN — лишь листья
       * длиннее четырёх символов. Сайт любого вида кладёт текст куда хочет: прямо в <footer>
       * и <header>, в <small>, <dd>, <option>, в div конструктора длиннее трёхсот символов, в
       * короткую подпись «Меню» или «Вход». Стенд «любой сайт» (scripts/any-site) показал:
       * всё это не собиралось и потому не доставлялось.
       *
       * Теперь собирается СОБСТВЕННЫЙ текст любого элемента — текст его узлов, а не детей:
       * дети собираются сами, повтора нет. Отсекается только то, в чём нет ни одной буквы
       * (числа, счётчики, символы); цены, почты и прочее защищённое отсекает isProtected выше.
       * В режиме shallow — по-прежнему только текстовые теги.
       */
      const isAlwaysCollect = /^(H[1-6]|P|BUTTON|A|LABEL|LI|TD|TH|CAPTION|FIGCAPTION|BLOCKQUOTE|OPTION|SUMMARY|LEGEND|DT|DD)$/.test(tag);
      if (!isAlwaysCollect) {
        if (config.scanDepth === 'shallow') continue;
        if (!/\p{L}/u.test(directText)) continue;
      }

      const parentSection = findParentSection(node);
      const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|${parentSection.type}|${tag.toLowerCase()}|${_buildSelector(node)}`);
      const { status, sig } = checkSignature(directText, contextKey, sigCache);

      // ── Метка с адресом: то, что мы сами положили, в работу не берём ──
      //
      // ПОЧЕМУ проверка НИЖЕ языковой ветки: язык обязан проверяться первым. Та же страница,
      // открытая в другой локали, отдаёт другой текст — метка на нём не совпадёт, и без языковой
      // ветки выше мы собрали бы чужой язык как авторский исходник.
      //
      // ПОЧЕМУ проверка НИЖЕ uniqueKey, а не сразу после чтения текста: uniqueKey считает
      // вхождение, и оно входит в context_key. Пропуск ДО подсчёта сдвигал бы вхождения всех
      // следующих текстов с тем же ключом: перевели первый абзац — и второй из `…|p.row#1`
      // становится `…|p.row#0`, то есть на сервере это новая запись, а прежняя осиротела. Это
      // ровно тот класс, из-за которого терялось 69% страницы (неуникальный ключ сниппета).
      // Пропущенный элемент обязан СЪЕСТЬ своё вхождение.
      //
      // ПОЧЕМУ пропуск поэлементный, а не отсечением поддерева: метка живёт на элементе, а
      // внутри помеченного блока сайт вправе дорисовать новый текст. Отсечение поддерева
      // (NodeFilter.FILTER_REJECT в acceptNode) потеряло бы такой текст навсегда.
      //
      // ПОЧЕМУ пропускаем ровно доставленное (`by`), а не любую метку — см. _isOurOutput.
      if (_isOurOutput(node, directText)) continue;

      // Skip unchanged texts unless force refresh
      if (status === 'current' && !config.forceRefresh) continue;

      const siblingContext = _getSiblingContext(node, hiding);

      // Ставим адрес на элемент: доставщику нужен адрес (сам он тип/место/вхождение не считает),
      // а владельцу и поддержке по метке видно, что этот текст у нас в работе. Переставляем и
      // тогда, когда метка уже стояла: клиент правит текст на своей странице, и изменившийся
      // текст обязан снова стать for_ytng — иначе правка потеряется.
      //
      // ПОЧЕМУ не пишем в прогоне локалей: activeLocale задаёт только runLocaleSweep, и там в
      // элементе лежит СОБСТВЕННАЯ копия сайта на другом языке. `for_ytng` на ней было бы
      // утверждением «этот текст мы взяли в работу как исходник», записанным нашей же рукой на
      // чужую страницу и неверным. Адрес этому проходу и не нужен: он ничего не доставляет.
      if (!config.activeLocale) {
        try {
          node.setAttribute('data-ytng', buildYtngMark({
            state: 'for',
            typeId: sectionTypeId(parentSection.type),
            place: getSectionOrder(parentSection.element),
            occurrence,
            hash: hashText(directText),
          }));
        } catch (_) {}
      }

      candidates.push({
        raw_text: directText,
        field_name: _inferFieldName(node, parentSection.type),
        component_name: parentSection.type,
        section_type: parentSection.type,
        section_order: getSectionOrder(parentSection.element),
        text_role: inferTextRole(node, parentSection.type),
        tag: tag.toLowerCase(),
        selector_hint: _buildSelector(node),
        ..._domBindingExtra(node, contextKey, occurrence),
        is_empty_opportunity: false,
        is_above_fold: isAboveFold(node),
        context_key: contextKey,
        source_hash: sig,
        signature_status: status,
        sibling_context: siblingContext,
        hidden_on_page: _hiddenOnPage(node, hiding),
        detected_language: config.baseLang,
        is_base_language: true
      });
    }
    } // обход корней текста

    // ── Image alt texts ──
    // Alt text is both a translation candidate and context for surrounding blocks
    document.querySelectorAll('img[alt]').forEach(el => {
      const text = el.getAttribute('alt').trim();
      if (!text || text.length < 2 || isProtected(text)) return;
      // alt доставляется с 24.09 — наш перевод обратно в работу не берём.
      if (_isOurOutput(el, text)) return;

      const detectedLang = detectLanguage(text);
      const isBaseLang = !detectedLang || detectedLang === config.baseLang;
      if (!isBaseLang) return; // only collect base-language alts

      const parentSection = findParentSection(el);
      const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|${parentSection.type}|img_alt|${hashText(text)}`);
      const { status, sig } = checkSignature(text, contextKey, sigCache);
      if (status === 'current' && !config.forceRefresh) return;

      // Collect surrounding context — what block does this image belong to?
      const siblingContext = _getSiblingContext(el, hiding);

      candidates.push({
        raw_text: text,
        field_name: 'img_alt',
        component_name: parentSection.type,
        section_type: parentSection.type,
        section_order: getSectionOrder(parentSection.element),
        text_role: 'description',
        tag: 'img',
        selector_hint: `img[alt="${text.slice(0, 30)}"]`,
        ..._domBindingExtra(el, contextKey, occurrence),
        is_empty_opportunity: false,
        is_above_fold: isAboveFold(el),
        context_key: contextKey,
        source_hash: sig,
        signature_status: status,
        sibling_context: siblingContext,
        // alt посетитель не читает, пока картинка показывается, — скрытый
        // текст по определению (аудит 08.11.2026: «Writer: always add …» в alt
        // видимой картинки шёл по политике видимого текста).
        hidden_on_page: true,
        detected_language: config.baseLang,
        is_base_language: true
      });
    });

    // ── Empty img alt (missing alt — SEO/accessibility opportunity) ──
    document.querySelectorAll('img:not([alt]), img[alt=""]').forEach(el => {
      // Skip decorative/icon images (tiny, no meaningful src)
      const src = el.getAttribute('src') || '';
      if (/icon|logo|sprite|pixel|1x1|blank/i.test(src)) return;
      if (el.width > 0 && el.width < 24) return; // too small = decorative

      const parentSection = findParentSection(el);
      const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|${parentSection.type}|img_alt_missing|${hashText(src.slice(-40))}`);
      const siblingContext = _getSiblingContext(el, hiding);

      candidates.push({
        raw_text: '',
        field_name: 'img_alt',
        component_name: parentSection.type,
        section_type: parentSection.type,
        section_order: getSectionOrder(parentSection.element),
        text_role: 'description',
        tag: 'img',
        selector_hint: `img[src*="${src.split('/').pop()?.slice(0, 30) || ''}"]`,
        ..._domBindingExtra(el, contextKey, occurrence),
        is_empty_opportunity: true, // missing alt = opportunity for SEO + accessibility
        is_above_fold: isAboveFold(el),
        context_key: contextKey,
        source_hash: '00000000',
        signature_status: 'new',
        sibling_context: siblingContext,
        detected_language: config.baseLang,
        is_base_language: true
      });
    });

    // ── Input placeholders ──
    if (config.scanDepth !== 'shallow') {
      document.querySelectorAll('input[placeholder], textarea[placeholder]').forEach(el => {
        const text = el.getAttribute('placeholder').trim();
        if (!text || isProtected(text)) return;
        // Placeholder мы подменяем сами (см. доставщик), а кэш подписей тут не спасает вообще:
        // в ключ входит сам текст (`|placeholder|${text.slice(0,20)}`), поэтому наш перевод —
        // это всегда НОВЫЙ ключ со статусом 'new'. Держит только метка.
        if (_isOurOutput(el, text)) return;
        const parentSection = findParentSection(el);
        const { key: contextKey, occurrence } = uniqueKey(`${baseUrl}|form|placeholder|${text.slice(0, 20)}`);
        const { status, sig } = checkSignature(text, contextKey, sigCache);
        if (status === 'current' && !config.forceRefresh) return;
        candidates.push({
          raw_text: text,
          field_name: 'placeholder',
          component_name: 'form',
          section_type: 'form',
          section_order: getSectionOrder(parentSection.element),
          text_role: 'placeholder',
          tag: el.tagName.toLowerCase(),
          selector_hint: `${el.tagName.toLowerCase()}[placeholder]`,
          ..._domBindingExtra(el, contextKey, occurrence),
          is_empty_opportunity: false,
          is_above_fold: isAboveFold(el),
          context_key: contextKey,
          source_hash: sig,
          signature_status: status,
          hidden_on_page: _hiddenOnPage(el, hiding),
          detected_language: config.baseLang,
          is_base_language: true
        });
      });
    }

    // ── Text that lives in an attribute, not in a node ──
    // A submit button reads its label from `value`; an icon-only control reads it from
    // `aria-label` or `title`. All three are read aloud and read on screen, and none of them is
    // reachable by a text walker.
    if (config.scanDepth !== 'shallow') {
      const attributeTargets = [
        ['input[type="submit"][value], input[type="button"][value]', 'value', 'button'],
        ['[aria-label]:not([aria-hidden="true"])', 'aria-label', 'label'],
        ['[title]:not([aria-hidden="true"])', 'title', 'label'],
      ];
      attributeTargets.forEach(([selector, attribute, role]) => {
        document.querySelectorAll(selector).forEach((el) => {
          if (SKIP_TAGS.has(el.tagName)) return;
          const text = String(el.getAttribute(attribute) || '').trim();
          if (!text || text.length < 2 || isProtected(text)) return;
          // Этот атрибут положил доставщик — это наш вывод, а не текст сайта.
          if (_isOurAttr(el, attribute, text)) return;
          // An aria-label that only repeats the visible text is not a second text.
          const visible = String(el.textContent || '').trim();
          if (attribute !== 'value' && visible && visible === text) return;
          const parentSection = findParentSection(el);
          const { key: contextKey, occurrence } = uniqueKey(
            `${baseUrl}|${parentSection.type}|${el.tagName.toLowerCase()}|${attribute}|${_buildSelector(el)}`,
          );
          const { status, sig } = checkSignature(text, contextKey, sigCache);
          if (status === 'current' && !config.forceRefresh) return;
          candidates.push({
            raw_text: text,
            field_name: attribute,
            component_name: parentSection.type,
            section_type: parentSection.type,
            section_order: getSectionOrder(parentSection.element),
            text_role: role,
            tag: el.tagName.toLowerCase(),
            selector_hint: _buildSelector(el),
            ..._domBindingExtra(el, contextKey, occurrence),
            dom_attribute: attribute,
            // aria-label и title посетитель на странице не читает — это
            // скрытый текст по определению (PR4); value кнопки виден, если
            // видна сама кнопка.
            hidden_on_page: attribute === 'value' ? _hiddenOnPage(el, hiding) : true,
            is_empty_opportunity: false,
            is_above_fold: isAboveFold(el),
            context_key: contextKey,
            source_hash: sig,
            signature_status: status,
            detected_language: detectLanguage(text) || config.baseLang,
            is_base_language: true,
          });
        });
      });
    }

    // ── i18n dictionary values (store, not DOM) ──
    const i18nCandidates = config.collectI18n !== false
      ? extractI18nStore(config, sigCache, baseUrl)
      : [];

    // Update signature cache with new/stale entries
    const updatedCache = { ...sigCache };
    for (const c of [...candidates, ...i18nCandidates]) {
      if (c.signature_status !== 'current') {
        updatedCache[c.context_key] = c.source_hash;
      }
    }
    saveSignatureCache(updatedCache);

    return candidates.concat(i18nCandidates);
  }

  function flattenI18nObject(obj, prefix) {
    const out = [];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? prefix + '.' + k : k;
      if (typeof v === 'string' && v.trim()) {
        out.push({ key: key, value: v.trim() });
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...flattenI18nObject(v, key));
      }
    }
    return out;
  }

  function extractI18nStore(config, sigCache, baseUrl) {
    const candidates = [];
    const lang = normalizeLangCode(config.activeLocale || config.baseLang) || 'en';
    const entries = [];

    try {
      const data = window.i18next?.store?.data;
      if (data && data[lang]) {
        for (const ns of Object.keys(data[lang])) {
          flattenI18nObject(data[lang][ns], ns).forEach(function (e) { entries.push(e); });
        }
      }
    } catch (_) {}

    try {
      const bag = window.__I18N__;
      const localeBag = (bag && bag[lang]) || (bag && bag.default);
      if (localeBag) flattenI18nObject(localeBag).forEach(function (e) { entries.push(e); });
    } catch (_) {}

    for (const storageKey of LOCALE_STORAGE_KEYS) {
      try {
        const raw = localStorage.getItem(storageKey + '.' + lang) || localStorage.getItem('i18n_' + lang);
        if (!raw || raw.charAt(0) !== '{') continue;
        flattenI18nObject(JSON.parse(raw)).forEach(function (e) { entries.push(e); });
      } catch (_) {}
    }

    const seen = new Set();
    for (const entry of entries) {
      const key = entry.key;
      const value = entry.value;
      if (!key || isProtected(value) || isProtected(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      const contextKey = baseUrl + '|i18n|' + lang + '|' + key;
      const sigResult = checkSignature(value, contextKey, sigCache);
      candidates.push({
        raw_text: value,
        field_name: key.split('.').pop() || 'i18n_value',
        component_name: 'i18n',
        section_type: 'i18n_dictionary',
        section_order: -2,
        text_role: 'ui_text',
        tag: 'i18n',
        selector_hint: 'i18n:' + key,
        stable_selector: 'i18n:' + key,
        dom_path: '',
        text_node_index: 0,
        is_empty_opportunity: false,
        is_above_fold: true,
        context_key: contextKey,
        source_hash: sigResult.sig,
        signature_status: sigResult.status,
        detected_language: lang,
        is_base_language: lang === normalizeLangCode(config.baseLang),
        binding_mode: 'i18n_key',
        i18n_key: key,
      });
    }
    return candidates;
  }

  // ─── Context Helpers ─────────────────────────────────────────────────────────

  function _getSiblingContext(el, hiding) {
    // Collect nearby heading + sibling texts + image alt text to give AI context.
    // Аудит 08.11.2026 (hidden-text): только ВИДИМЫЙ текст соседей — скрытый
    // сосед или скрытый потомок соседа подсказкой не едет (_visibleText).
    const ctx = {};
    const hid = hiding || _hidingContext();
    const section = findParentSection(el).element;

    // Nearest heading in the same section
    const heading = section.querySelector('h1, h2, h3');
    if (heading && heading !== el) {
      const text = _visibleText(heading, hid, 100);
      if (text) ctx.nearby_heading = text;
    }

    // Adjacent siblings
    const prevSibling = el.previousElementSibling;
    if (prevSibling) {
      const text = _visibleText(prevSibling, hid, 80);
      if (text) ctx.prev_sibling_text = text;
    }
    const nextSibling = el.nextElementSibling;
    if (nextSibling) {
      const text = _visibleText(nextSibling, hid, 80);
      if (text) ctx.next_sibling_text = text;
    }

    // Image alt text — from the same section block
    // Useful context: tells AI what visual is present next to this text/empty field.
    // Alt скрытой картинки — не контекст.
    const imgs = section.querySelectorAll('img[alt]');
    const alts = [];
    for (const img of imgs) {
      const alt = img.getAttribute('alt').trim();
      if (alt && !isProtected(alt) && alt.length > 1 && !_hiddenOnPage(img, hid)) {
        alts.push(alt.slice(0, 80));
      }
      if (alts.length >= 3) break; // max 3 alts per section for context
    }
    if (alts.length) ctx.nearby_image_alts = alts;

    return ctx;
  }

  function _buildSelector(el) {
    // Build a short readable selector for tracking
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls = el.className ? '.' + String(el.className).trim().split(/\s+/).slice(0, 2).join('.') : '';
    return `${tag}${id}${cls}`.slice(0, 80);
  }

  function _buildStableDomPath(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node.tagName.toLowerCase() !== 'html') {
      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
      const idx = siblings.indexOf(node) + 1;
      parts.unshift(`${tag}:nth-of-type(${idx})`);
      node = parent;
    }
    return parts.length ? `html > ${parts.join(' > ')}` : '';
  }

  function _buildStableSelector(el, contextKey) {
    if (contextKey) return `[data-ytng-context-key="${String(contextKey).replace(/"/g, '\\"')}"]`;
    if (!el) return '';
    if (el.id) return `#${CSS.escape(el.id)}`;
    const role = el.getAttribute('role');
    const aria = el.getAttribute('aria-label');
    if (role && aria) {
      return `${el.tagName.toLowerCase()}[role="${role}"][aria-label="${String(aria).replace(/"/g, '\\"')}"]`;
    }
    return _buildStableDomPath(el);
  }

  /**
   * Which occurrence of its context key this text is.
   *
   * This replaces a stub that returned 0 for everything, which is why the field could
   * never disambiguate two texts sharing a key — and why 69% of a Tailwind page was
   * dropped as duplicate. The value is supplied by uniqueKey() during extraction; the
   * default keeps the older two-argument call sites (meta tags, i18n store) working, as
   * their keys are already unique by construction.
   */
  function _domBindingExtra(el, contextKey, occurrence = 0) {
    return {
      stable_selector: _buildStableSelector(el, contextKey),
      dom_path: el ? _buildStableDomPath(el) : '',
      text_node_index: Number.isInteger(occurrence) ? occurrence : 0,
    };
  }

  function _inferFieldName(el, sectionType) {
    const tag = el.tagName;
    if (/^H1$/.test(tag)) return 'headline';
    if (/^H[2-4]$/.test(tag)) return 'subheadline';
    if (tag === 'P') return sectionType === 'hero' ? 'hero_body' : 'body_text';
    if (tag === 'BUTTON' || tag === 'A') return 'cta_label';
    if (tag === 'LABEL') return 'form_label';
    if (tag === 'LI') return 'list_item';
    if (tag === 'FIGCAPTION') return 'caption';
    if (tag === 'BLOCKQUOTE') return 'quote';
    return 'ui_text';
  }

  // ─── Collect Mode ────────────────────────────────────────────────────────────

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function filterCandidatesToSend(candidates, config) {
    return candidates.filter(c =>
      c.signature_status !== 'current' || c.is_translation_slot || c.is_empty_opportunity || config.forceRefresh
    );
  }

  function resolveCollectUrl(config) {
    return config.collectUrl || `${API_BASE}/collect`;
  }

  async function postCollect(config, opts = {}) {
    const {
      sourceUrl = window.location.href,
      pageTitle = document.title,
      candidates = [],
      silent = false,
      exploreSignal = false,
      exploreComplete = false,
      localeSweep = false,
      localeSweepComplete = false,
      activeLocale = null,
      localeSweepLangs = null,
    } = opts;

    try {
      const res = await fetch(resolveCollectUrl(config), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Ytng-Key': config.apiKey,
          'X-Ytng-Version': SCRIPT_VERSION,
        },
        body: JSON.stringify({
          project_id: config.projectId,
          source_url: sourceUrl,
          page_title: pageTitle,
          base_language: config.baseLang,
          target_languages: config.targetLangs,
          scan_depth: config.scanDepth,
          client_profile: config.profile,
          platform: config.platform,
          snippet_version: SCRIPT_VERSION,
          explore_signal: exploreSignal,
          explore_complete: exploreComplete,
          // Ties this batch to the run that sent the browser here. The scan stage is waiting on
          // exactly this token; without it a walk is just another visitor's collect.
          scan_token: window.__YTNG_SCAN_TOKEN__ || null,
          // Secret of OUR scanner's session (never on the page as a readable global).
          scan_secret: _scanSecret,
          scan_pages: window.__YTNG_SCAN_PAGES__ || 0,
          scan_locales: window.__YTNG_SCAN_LOCALES__ || 0,
          onboarding_explore: exploreSignal,
          locale_sweep: localeSweep,
          locale_sweep_complete: localeSweepComplete,
          active_locale: activeLocale,
          locale_sweep_langs: localeSweepLangs,
          candidates,
        }),
      });

      if (!res.ok) {
        if (!silent) console.warn('[Ytng] Collect API error:', res.status);
        return { success: false, error: res.status };
      }

      return await res.json();
    } catch (err) {
      if (!silent) console.warn('[Ytng] Collect failed:', err.message);
      return { success: false, error: err.message };
    }
  }

  async function postCollectBatched(config, candidates, meta = {}) {
    let sent = 0;
    let lastResult = null;

    for (let i = 0; i < candidates.length; i += COLLECT_BATCH_SIZE) {
      const batch = candidates.slice(i, i + COLLECT_BATCH_SIZE);
      lastResult = await postCollect(config, {
        sourceUrl: meta.sourceUrl || window.location.href,
        pageTitle: meta.pageTitle || document.title,
        candidates: batch,
        silent: meta.silent,
      });
      if (!lastResult?.success) break;
      sent += batch.length;
      if (i + COLLECT_BATCH_SIZE < candidates.length) await sleep(120);
    }

    return { sent, api_result: lastResult };
  }


  // ─── Locale sweep (project-driven, all target_languages) ─────────────────

  function normalizeLangCode(lang) {
    const primary = String(lang || '').trim().toLowerCase().split('-')[0];
    if (primary === 'iw') return 'he';
    return primary || '';
  }

  function buildProjectLocales(baseLang, targetLangs) {
    const base = normalizeLangCode(baseLang) || 'en';
    const out = new Set([base]);
    for (const t of targetLangs || []) {
      const n = normalizeLangCode(t);
      if (n) out.add(n);
    }
    return [...out];
  }

  function localeContextKey(baseUrl, activeLocale, contextKey) {
    if (!activeLocale) return contextKey;
    const prefix = baseUrl + '|' + activeLocale + '|';
    if (contextKey.startsWith(prefix)) return contextKey;
    if (contextKey.startsWith(baseUrl + '|')) {
      return prefix + contextKey.slice(baseUrl.length + 1);
    }
    return prefix + contextKey;
  }

  function syncConfigFromServer(config, apiResult) {
    if (!apiResult) return config;
    if (apiResult.base_language) config.baseLang = normalizeLangCode(apiResult.base_language) || config.baseLang;
    if (Array.isArray(apiResult.target_languages) && apiResult.target_languages.length) {
      config.targetLangs = apiResult.target_languages.map(normalizeLangCode).filter(Boolean);
    }
    return config;
  }

  async function getManifestConfig() {
    try {
      if (typeof window.__YOUR_TONGUE_GET_SITE_MANIFEST__ === 'function') {
        return await window.__YOUR_TONGUE_GET_SITE_MANIFEST__();
      }
      if (window.__YOUR_TONGUE_SITE_MANIFEST__) return window.__YOUR_TONGUE_SITE_MANIFEST__;
    } catch (_) {}
    return null;
  }

  function captureLocaleState() {
    const state = { localStorage: {}, htmlLang: document.documentElement.lang || '' };
    for (const key of LOCALE_STORAGE_KEYS) {
      try {
        const v = localStorage.getItem(key);
        if (v != null) state.localStorage[key] = v;
      } catch (_) {}
    }
    return state;
  }

  async function restoreLocaleState(state) {
    if (!state) return;
    for (const [key, val] of Object.entries(state.localStorage || {})) {
      try { localStorage.setItem(key, val); } catch (_) {}
    }
    if (state.htmlLang != null) document.documentElement.setAttribute('lang', state.htmlLang);
    window.dispatchEvent(new Event('ytng-locale-changed'));
  }

  async function switchLocale(lang, manifest) {
    const code = normalizeLangCode(lang);
    if (!code) return false;
    let hit = false;
    const sw = manifest?.locale_switch;

    if (sw?.type === 'localStorage' && sw.key) {
      try {
        localStorage.setItem(sw.key, code);
        window.dispatchEvent(new StorageEvent('storage', { key: sw.key, newValue: code }));
        hit = true;
      } catch (_) {}
    } else if (sw?.type === 'i18next' && window.i18next?.changeLanguage) {
      try { await window.i18next.changeLanguage(code); hit = true; } catch (_) {}
    } else if (sw?.type === 'custom' && typeof window.__YTNG_SWITCH_LOCALE__ === 'function') {
      try { hit = !!(await window.__YTNG_SWITCH_LOCALE__(code)); } catch (_) {}
    }

    if (!hit) {
      for (const key of LOCALE_STORAGE_KEYS) {
        try {
          localStorage.setItem(key, code);
          hit = true;
        } catch (_) {}
      }
    }

    if (!hit && window.i18next?.changeLanguage) {
      try { await window.i18next.changeLanguage(code); hit = true; } catch (_) {}
    }

    if (!hit) {
      const el = document.querySelector(
        '[data-lang="' + code + '"], [data-language="' + code + '"], button[lang="' + code + '"], a[lang="' + code + '"]'
      );
      if (el) { el.click(); hit = true; }
    }

    window.dispatchEvent(new CustomEvent('ytng-locale-request', { detail: { lang: code } }));
    window.dispatchEvent(new Event('ytng-locale-changed'));
    document.documentElement.setAttribute('lang', code);
    return hit;
  }

  function tagCandidatesForActiveLocale(candidates, config) {
    const active = normalizeLangCode(config.activeLocale);
    if (!active) return candidates;
    const base = normalizeLangCode(config.baseLang) || 'en';
    const baseUrl = window.location.origin + window.location.pathname;
    return candidates.map((c) => ({
      ...c,
      detected_language: active,
      is_base_language: active === base,
      is_translation_slot: false,
      context_key: localeContextKey(baseUrl, active, c.context_key || ''),
      locale_sweep: true,
    }));
  }

  async function switchLocaleUrlPrefix(code, baseLang) {
    const target = normalizeLangCode(code);
    const base = normalizeLangCode(baseLang);
    try {
      const path = window.location.pathname || '/';
      const stripped = path.replace(/^\/(ru|he|en|de|fr|es|it|uk|ar|zh|ja|pt)(?=\/|$)/i, '') || '/';
      const nextPath = target === base
        ? (stripped || '/')
        : '/' + target + (stripped === '/' ? '' : stripped);
      if (window.location.pathname !== nextPath) {
        window.history.pushState({ __ytng_locale: target }, '', nextPath + window.location.search + window.location.hash);
        window.dispatchEvent(new PopStateEvent('popstate', { state: { __ytng_locale: target } }));
        await sleep(LOCALE_SWEEP_RENDER_MS);
        return true;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function runLocaleSweep(config) {
    if (config.localeSweep === false) {
      return { locales: 0, blocks: 0, switched: 0, skipped: 'locale_sweep_disabled' };
    }
    const manifest = await getManifestConfig();
    const manifestLangs = Array.isArray(manifest?.languages) ? manifest.languages
      : Array.isArray(manifest?.locales) ? manifest.locales : [];
    const locales = buildProjectLocales(config.baseLang, config.targetLangs);
    if (manifestLangs.length) {
      const extra = new Set(locales);
      const targetSet = new Set((config.targetLangs || []).map(normalizeLangCode));
      const base = normalizeLangCode(config.baseLang);
      for (const m of manifestLangs) {
        const n = normalizeLangCode(m);
        if (n && (n === base || targetSet.has(n))) extra.add(n);
      }
      locales.length = 0;
      locales.push(...extra);
    }
    if (locales.length <= 1) return { locales: 0, blocks: 0, switched: 0 };

    const savedState = captureLocaleState();
    const seenKeys = new Set();
    let blocks = 0;
    let switched = 0;

    for (const lang of locales) {
      let ok = false;
      if (config.localeSweepMode === 'url_prefix') {
        ok = await switchLocaleUrlPrefix(lang, config.baseLang);
      } else {
        ok = await switchLocale(lang, manifest);
      }
      if (ok) switched += 1;
      await sleep(LOCALE_SWEEP_RENDER_MS);

      const sweepConfig = { ...config, activeLocale: lang, forceRefresh: true };
      let extracted = extractCandidates(sweepConfig);
      extracted = tagCandidatesForActiveLocale(extracted, sweepConfig);
      const toSend = dedupeByContextKey(
        filterCandidatesToSend(extracted, sweepConfig),
        seenKeys
      );

      if (toSend.length) {
        const batchRes = await postCollectBatched(sweepConfig, toSend, {
          silent: true,
          localeSweep: true,
          activeLocale: lang,
        });
        blocks += batchRes.sent || 0;
      }
    }

    await restoreLocaleState(savedState);
    await postCollect(config, {
      candidates: [],
      silent: true,
      localeSweepComplete: true,
      localeSweepLangs: locales,
    });

    return { locales: locales.length, blocks, switched };
  }

  // ─── Onboarding explore (once) ───────────────────────────────────────────────

  function exploreDoneKey(projectId) {
    return STORAGE_PREFIX + 'explore_done_' + projectId;
  }

  function isExploreDone(config) {
    if (window.__YTNG_EXPLORE_DONE__ === true) return true;
    try {
      return localStorage.getItem(exploreDoneKey(config.projectId)) === '1';
    } catch (_) {
      return false;
    }
  }

  function markExploreDone(config) {
    window.__YTNG_EXPLORE_DONE__ = true;
    try {
      localStorage.setItem(exploreDoneKey(config.projectId), '1');
    } catch (_) {}
  }

  function isSpaProfile(config) {
    if (config.profile === 'spa') return true;
    if (String(config.scoutMode || '').includes('spa')) return true;
    return SPA_PLATFORMS.has(String(config.platform || '').toLowerCase());
  }

  function normalizeRouteUrls(routes, origin) {
    const out = [];
    for (const route of routes || []) {
      if (typeof route === 'string') {
        // Приёмник вправе отдать путь ('/pricing', так в его же тесте), а не полный адрес.
        // navigateToRoute разбирает адрес через new URL() без базы — путь там бросал
        // «Invalid URL», и обход SPA обрывался на первом же маршруте.
        try { out.push(new URL(route, origin).href); } catch (_) { out.push(route); }
        continue;
      }
      if (route?.url) {
        out.push(route.url);
        continue;
      }
      if (route?.path) {
        try {
          out.push(new URL(route.path, origin).href);
        } catch (_) {
          out.push(origin.replace(/\/$/, '') + (route.path.startsWith('/') ? route.path : '/' + route.path));
        }
      }
    }
    return [...new Set(out.filter(Boolean))];
  }

  function routesFromApiResult(apiResult, origin) {
    const routes = apiResult?.client_crawl?.routes;
    if (!routes?.length) return [];
    return normalizeRouteUrls(routes, origin);
  }

  function samePageUrl(a, b) {
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      return ua.origin + ua.pathname + ua.search === ub.origin + ub.pathname + ub.search;
    } catch (_) {
      return a === b;
    }
  }

  async function navigateToRoute(targetUrl) {
    const current = window.location.href;
    if (current === targetUrl) return true;
    const target = new URL(targetUrl);
    try {
      history.pushState({ __ytng_explore: true }, '', target.pathname + target.search + target.hash);
      window.dispatchEvent(new PopStateEvent('popstate', { state: { __ytng_explore: true } }));
      return true;
    } catch (_) {
      try {
        window.location.assign(targetUrl);
        return false;
      } catch (err) {
        console.warn('[Ytng] Navigation failed:', err.message);
        return false;
      }
    }
  }

  function renderWaitMs(routeIndex, totalRoutes) {
    const t = totalRoutes > 1 ? routeIndex / (totalRoutes - 1) : 0.5;
    return Math.round(EXPLORE_RENDER_MIN_MS + t * (EXPLORE_RENDER_MAX_MS - EXPLORE_RENDER_MIN_MS));
  }

  /**
   * Дождаться, пока страница догрузится. Магазины, ленты, приложения рисуют текст ПОСЛЕ
   * загрузки: товары приходят запросом, статьи подгружаются. Скан раньше собирал страницу
   * сразу и сообщал «готово», а сканер на это закрывал окно: догруженный текст не собирался
   * и потому не доставлялся никогда (стенд «любой сайт»: магазин 3 текста из 21).
   *
   * Ждём минимум LATE_MIN_MS, дальше — пока DOM молчит LATE_QUIET_MS, но не дольше
   * LATE_MAX_MS. Только в сессии скана: посетитель этого не ждёт.
   */
  const LATE_MIN_MS = 3000;
  const LATE_QUIET_MS = 1500;
  const LATE_MAX_MS = 10000;

  function _waitForDomSettle() {
    return new Promise((resolve) => {
      if (!document.body || typeof MutationObserver === 'undefined') { resolve(false); return; }
      const started = Date.now();
      let changed = false;
      let lastChange = started;
      const obs = new MutationObserver(() => { changed = true; lastChange = Date.now(); });
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      const tick = setInterval(() => {
        const now = Date.now();
        const settled = now - started >= LATE_MIN_MS && now - lastChange >= LATE_QUIET_MS;
        if (settled || now - started >= LATE_MAX_MS) {
          clearInterval(tick);
          obs.disconnect();
          resolve(changed);
        }
      }, 200);
    });
  }

  function dedupeByContextKey(candidates, seenKeys) {
    const out = [];
    for (const c of candidates) {
      if (!c.context_key || seenKeys.has(c.context_key)) continue;
      seenKeys.add(c.context_key);
      out.push(c);
    }
    return out;
  }

  async function fetchExploreRoutes(config) {
    for (let attempt = 0; attempt < EXPLORE_SERVER_ROUTE_ATTEMPTS; attempt++) {
      const apiResult = await postCollect(config, {
        candidates: [],
        silent: true,
        exploreSignal: true,
      });
      const routes = routesFromApiResult(apiResult, window.location.origin);
      if (routes.length) return routes;
      await sleep(EXPLORE_ROUTE_RETRY_MS + attempt * 800);
    }
    return [];
  }

  async function runSpaExploreWalk(config, firstApiResult) {
    const originHref = window.location.href;
    let routes = routesFromApiResult(firstApiResult, window.location.origin);
    if (!routes.length) routes = await fetchExploreRoutes(config);
    routes = routes.filter(url => !samePageUrl(url, originHref));
    if (!routes.length) return { pages: 0, blocks: 0 };

    const seenKeys = new Set();
    let pages = 0;
    let blocks = 0;

    try {
      for (let i = 0; i < routes.length; i++) {
        const routeUrl = routes[i];
        const navigated = await navigateToRoute(routeUrl);
        if (!navigated) break;
        await sleep(renderWaitMs(i, routes.length));

        const walkConfig = { ...config, forceRefresh: true };
        const extracted = extractCandidates(walkConfig);
        const toSend = dedupeByContextKey(filterCandidatesToSend(extracted, walkConfig), seenKeys);
        if (toSend.length) {
          const batchRes = await postCollectBatched(walkConfig, toSend, { silent: true });
          blocks += batchRes.sent || 0;
        }
        pages += 1;
        // Visible to the waiting scan stage: a session with pages climbing is a walk in progress,
        // and one that stalls is told apart from one nobody ever served.
        window.__YTNG_SCAN_PAGES__ = pages;
        _updateScanBanner(pages, routes.length);
      }
    } finally {
      if (!samePageUrl(window.location.href, originHref)) {
        try {
          const origin = new URL(originHref);
          history.pushState({ __ytng_explore_restore: true }, '', origin.pathname + origin.search + origin.hash);
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __ytng_explore_restore: true } }));
        } catch (_) {}
      }
    }

    return { pages, blocks };
  }

  /** Option can arrive as a CSV string (data-attrs) or a ready array (init() config re-passed into exploreOnce). */
  function parseListOption(value) {
    if (!value) return [];
    const list = Array.isArray(value) ? value : String(value).split(',');
    return list.map((s) => String(s).trim()).filter(Boolean);
  }

  async function exploreOnce(options) {
    const scriptTag = document.currentScript || document.querySelector('script[data-key]');
    const config = mergeScoutIntoConfig({
      apiKey:       options?.apiKey     || scriptTag?.getAttribute('data-key')          || '',
      projectId:    options?.projectId  || scriptTag?.getAttribute('data-project')       || '',
      collectUrl:   options?.collectUrl || scriptTag?.getAttribute('data-collect-url')   || '',
      profile:      options?.profile    || scriptTag?.getAttribute('data-profile')       || 'standard',
      platform:     options?.platform   || scriptTag?.getAttribute('data-platform')    || '',
      baseLang:     options?.baseLang   || scriptTag?.getAttribute('data-base-lang')     || 'en',
      targetLangs:  parseListOption(options?.targetLangs || scriptTag?.getAttribute('data-target-langs')),
      scanDepth:    options?.scanDepth  || scriptTag?.getAttribute('data-scan-depth')    || 'normal',
      forceRefresh: true,
    }, scriptTag, options);

    if (!config.apiKey || !config.projectId) {
      console.warn('[Ytng] exploreOnce: missing apiKey or projectId');
      return { skipped: 'missing_config' };
    }

    // A scan session is the run walking the site; "already done" is a visitor's memory and has no
    // authority over it.
    if (isExploreDone(config) && !window.__YTNG_SCAN_TOKEN__ && options?.scan !== true) {
      return { skipped: 'already_done' };
    }

    if (window.__YTNG_EXPLORE_ACTIVE__) {
      return { skipped: 'in_progress' };
    }
    window.__YTNG_EXPLORE_ACTIVE__ = true;

    try {
      const initialCandidates = extractCandidates(config);
      const initialToSend = filterCandidatesToSend(initialCandidates, config);
      const exploreRes = await postCollect(config, {
        candidates: initialToSend,
        exploreSignal: true,
        silent: false,
      });

      if (!exploreRes?.success) {
        return { error: exploreRes?.error || exploreRes?.message || 'explore_failed' };
      }

      syncConfigFromServer(config, exploreRes);

      let spaWalk = { pages: 0, blocks: 0 };
      if (isSpaProfile(config)) {
        spaWalk = await runSpaExploreWalk(config, exploreRes);
      }

      const localeSweep = await runLocaleSweep(config);
      window.__YTNG_SCAN_LOCALES__ = localeSweep.locales || 0;

      // Догруженный текст — до «готово»: после него сканер закрывает окно.
      if (await _waitForDomSettle()) {
        const lateConfig = { ...config, forceRefresh: true };
        const seen = new Set(initialToSend.map((c) => c.context_key).filter(Boolean));
        const late = dedupeByContextKey(filterCandidatesToSend(extractCandidates(lateConfig), lateConfig), seen);
        if (late.length) await postCollectBatched(lateConfig, late, { silent: true });
      }

      await postCollect(config, {
        candidates: [],
        exploreComplete: true,
        silent: true,
      });

      markExploreDone(config);
      /**
       * A window the run opened is the run's to close. Left open it keeps a second copy of the
       * site alive in the owner's browser, and every one of its clicks would collect text again.
       * A window nobody opened (a person on the site with ?ytng_scan) is left alone.
       */
      if (window.__YTNG_SCAN_TOKEN__) {
        try {
          if (window.opener && !window.opener.closed) window.close();
        } catch (_) {}
      }
      return {
        explored: true,
        profile: config.profile,
        route_map_id: exploreRes.route_map_id,
        plan_status: exploreRes.plan_status,
        spa_pages: spaWalk.pages,
        spa_blocks: spaWalk.blocks,
        locale_sweep_locales: localeSweep.locales,
        locale_sweep_blocks: localeSweep.blocks,
        locale_sweep_switched: localeSweep.switched,
      };
    } finally {
      window.__YTNG_EXPLORE_ACTIVE__ = false;
    }
  }

  /**
   * Scan the DOM now; hand back a promise for the upload.
   *
   * The scan reads the page's own text and MUST run before the gender pass touches a node.
   * The UPLOAD must not block anything: measured on the polygon, a first visit with an empty
   * signature cache spent about forty seconds POSTing candidates.
   */
  function collectScan(config) {
    const candidates = extractCandidates(config);
    const toSend = filterCandidatesToSend(candidates, config);
    return {
      candidates,
      toSend,
      upload: () => collectUpload(config, candidates, toSend),
    };
  }

  async function collectUpload(config, candidates, toSend) {
    if (!toSend.length) {
      return {
        collected: 0,
        skipped_unchanged: candidates.length,
        api_result: null,
      };
    }

    const batchRes = await postCollectBatched(config, toSend);
    const apiResult = batchRes.api_result;
    if (!apiResult?.success) {
      return {
        collected: 0,
        error: apiResult?.error,
        skipped_unchanged: candidates.length - toSend.length,
      };
    }

    return {
      collected: batchRes.sent || 0,
      skipped_unchanged: candidates.length - toSend.length,
      api_result: apiResult,
      explicit_recon_required: apiResult.explicit_recon_required === true,
    };
  }

  /** Scan and upload, awaited — the shape the public API and every caller outside run() use. */
  async function collect(config) {
    const { candidates, toSend } = collectScan(config);
    return collectUpload(config, candidates, toSend);
  }

  // ─── Visitor language (for the Gender widget) ────────────────────────────────

  /**
   * Which language is the visitor actually reading?
   *
   * Measured on the live polygon 2026-08-18: with the site switched to Hebrew — its own nav in
   * Hebrew, `<html lang="he" dir="rtl">` — our runtime carried `data-ytng-lang="ru"` and had
   * applied the BASE-language overlay, so every text our pipeline owns stayed Russian on a
   * Hebrew page. The owner's words: "перевод на иврит не везде на сайте встал. отдаёт
   * оригинальный язык."
   *
   * The old order asked ?lang=, then our own STORAGE_PREFIX + 'lang', then navigator.language:
   * three sources that describe OUR switcher and the browser, and none that describes what the
   * site is showing right now. The site's language is a fact on the page — the `lang` attribute
   * it sets for screen readers and search engines, and i18next's current language when the site
   * uses it. Those come first now.
   *
   * Deliberately NOT the generic keys in SITE_LANG_KEYS: our own locale sweep writes them
   * during a scan session, and on the polygon they said 'he' while the site rendered Russian
   * from a key of its own (lf_lang). A value we wrote is not evidence about the site.
   */
  function _detectUserLang(config) {
    const known = (code) => {
      const lang = _normalizeLang(code);
      if (!lang) return null;
      if ((config.targetLangs || []).includes(lang)) return lang;
      return lang === _normalizeLang(config.baseLang) ? lang : null;
    };
    // 1. An explicit request beats everything.
    try {
      const urlLang = known(new URLSearchParams(window.location.search).get('lang'));
      if (urlLang) return urlLang;
    } catch (_) {}
    // 2. What the page says it is.
    const htmlLang = known(document.documentElement.getAttribute('lang'));
    if (htmlLang) return htmlLang;
    // 3. What the site's own i18n says it is.
    try {
      const i18nLang = known((window.i18next || window.i18n || {}).language);
      if (i18nLang) return i18nLang;
    } catch (_) {}
    // 4. Our own remembered choice, then the browser.
    try {
      const stored = known(localStorage.getItem(STORAGE_PREFIX + 'lang'));
      if (stored) return stored;
    } catch (_) {}
    return known((navigator.language || '').split('-')[0]);
  }

  /**
   * The language whose texts the Gender widget is rendering right now. The overlay that used
   * to set it on every delivery is gone (06.10.2026); the widget records its own language in
   * _genderWidget.lang and reads this only as a fallback.
   */
  let _appliedLang = null;

  // ─── Gender Mode ─────────────────────────────────────────────────────────────

  const GENDER_WIDGET_Z = 2147483000;
  const GENDER_OPTION_ORDER = ['male', 'neutral', 'female'];
  function _genderStorageKey(projectId) {
    return `ytng:${projectId}:gender`;
  }

  function resolveGenderRuntimeUrl(config) {
    const collect = resolveCollectUrl(config);
    if (collect.includes('collectFromSnippet')) {
      return collect.replace('collectFromSnippet', 'getYtGenderRuntime');
    }
    return `${API_BASE}/gender-runtime`;
  }

  /**
   * The icons are drawn, not typed.
   *
   * They used to be the characters ♂ ♀ ⚥ rendered in whatever font the customer's page
   * happened to load. On the owner's own page the result was: "женская кнопка выглядит как
   * кнопка для обоих полов" — U+26A5 (the combined sign) has no glyph in most system fonts, so the
   * neutral button fell back to something that read as a second ♀ and the three buttons became
   * indistinguishable. An SVG we ship looks the same everywhere.
   *
   * Neutral is deliberately NOT a combined male/female mark: at 20 pixels that is exactly the
   * shape that got confused for the feminine one. A circle with a single bar reads as "neither",
   * which is what the neutral form is.
   */
  const GENDER_ICON_PATHS = {
    female: '<circle cx="12" cy="9" r="4.2"/><path d="M12 13.2V20"/><path d="M8.8 17.2h6.4"/>',
    male: '<circle cx="10.2" cy="13.8" r="4.2"/><path d="M13.6 10.4 19.2 4.8"/><path d="M14.4 4.8H19.2V9.6"/>',
    neutral: '<circle cx="12" cy="12" r="7"/><path d="M8.5 12h7"/>',
  };

  const GENDER_TONES = { female: '#e5449b', male: '#2f6bff', neutral: '#0f9d8f' };
  // Shown once inside the menu: the visitor can move the button, and nobody discovers that alone.
  const GENDER_DRAG_HINTS = {
    ru: 'Кнопку можно перетащить',
    en: 'Drag the button to move it',
    he: 'ניתן לגרור את הכפתור',
    ar: 'يمكن سحب الزر',
  };

  // The rail shows the chosen form as a word next to its icon, so the widget says what it does
  // without a hover. Long enough to be unambiguous, short enough not to become a banner.
  // Only the two gendered forms are named. "Neutral" needs no word — it is the state of not
  // having chosen, and a label for it makes the rail wider than the thing it controls.
  /**
   * The words on the control, in the language the visitor is reading.
   *
   * It said «Он» / «Она» on an English page and on a Hebrew one: the labels were resolved from a
   * three-language table with an English fallback, and the language came from <html lang>, which
   * a site is free to leave at its default while showing something else entirely. A control whose
   * words are in a language the visitor does not read is not a control.
   *
   * Every language the product can process gets its own words here. The order inside a row is
   * always feminine, masculine, neutral. `change` is the accessible name of the button itself.
   */
  const GENDER_LABELS = {
    en: { female: 'She', male: 'He', neutral: 'Neutral', change: 'Form of address' },
    ru: { female: 'Она', male: 'Он', neutral: 'Нейтрально', change: 'Форма обращения' },
    uk: { female: 'Вона', male: 'Він', neutral: 'Нейтрально', change: 'Форма звертання' },
    be: { female: 'Яна', male: 'Ён', neutral: 'Нейтральна', change: 'Форма звароту' },
    bg: { female: 'Тя', male: 'Той', neutral: 'Неутрално', change: 'Форма на обръщение' },
    sr: { female: 'Она', male: 'Он', neutral: 'Неутрално', change: 'Облик обраћања' },
    hr: { female: 'Ona', male: 'On', neutral: 'Neutralno', change: 'Oblik obraćanja' },
    sl: { female: 'Ona', male: 'On', neutral: 'Nevtralno', change: 'Oblika naslavljanja' },
    pl: { female: 'Ona', male: 'On', neutral: 'Neutralnie', change: 'Forma zwracania się' },
    cs: { female: 'Ona', male: 'On', neutral: 'Neutrálně', change: 'Oslovení' },
    sk: { female: 'Ona', male: 'On', neutral: 'Neutrálne', change: 'Oslovenie' },
    he: { female: 'נקבה', male: 'זכר', neutral: 'ניטרלי', change: 'צורת פנייה' },
    ar: { female: 'مؤنّث', male: 'مذكر', neutral: 'محايد', change: 'صيغة المخاطبة' },
    fa: { female: 'مؤنث', male: 'مذکر', neutral: 'بی‌طرف', change: 'شکل خطاب' },
    es: { female: 'Ella', male: 'Él', neutral: 'Neutro', change: 'Forma de tratamiento' },
    pt: { female: 'Ela', male: 'Ele', neutral: 'Neutro', change: 'Forma de tratamento' },
    fr: { female: 'Elle', male: 'Il', neutral: 'Neutre', change: 'Forme d’adresse' },
    it: { female: 'Lei', male: 'Lui', neutral: 'Neutro', change: 'Forma di cortesia' },
    ro: { female: 'Feminin', male: 'Masculin', neutral: 'Neutru', change: 'Formă de adresare' },
    ca: { female: 'Ella', male: 'Ell', neutral: 'Neutre', change: 'Forma de tractament' },
    de: { female: 'Sie', male: 'Er', neutral: 'Neutral', change: 'Anredeform' },
    nl: { female: 'Zij', male: 'Hij', neutral: 'Neutraal', change: 'Aanspreekvorm' },
    sv: { female: 'Hon', male: 'Han', neutral: 'Neutral', change: 'Tilltalsform' },
    da: { female: 'Hun', male: 'Han', neutral: 'Neutral', change: 'Tiltaleform' },
    no: { female: 'Hun', male: 'Han', neutral: 'Nøytral', change: 'Tiltaleform' },
    fi: { female: 'Nainen', male: 'Mies', neutral: 'Neutraali', change: 'Puhuttelumuoto' },
    et: { female: 'Naine', male: 'Mees', neutral: 'Neutraalne', change: 'Pöördumisvorm' },
    lv: { female: 'Sieviete', male: 'Vīrietis', neutral: 'Neitrāls', change: 'Uzrunas forma' },
    lt: { female: 'Ji', male: 'Jis', neutral: 'Neutralu', change: 'Kreipimosi forma' },
    el: { female: 'Θηλυκό', male: 'Αρσενικό', neutral: 'Ουδέτερο', change: 'Μορφή προσφώνησης' },
    hu: { female: 'Nő', male: 'Férfi', neutral: 'Semleges', change: 'Megszólítás' },
    tr: { female: 'Kadın', male: 'Erkek', neutral: 'Nötr', change: 'Hitap biçimi' },
    hi: { female: 'स्त्री', male: 'पुरुष', neutral: 'तटस्थ', change: 'संबोधन रूप' },
    id: { female: 'Perempuan', male: 'Pria', neutral: 'Netral', change: 'Bentuk sapaan' },
    vi: { female: 'Nữ', male: 'Nam', neutral: 'Trung tính', change: 'Cách gọi' },
    th: { female: 'หญิง', male: 'ชาย', neutral: 'เป็นกลาง', change: 'รูปแบบการเรียก' },
    ja: { female: '女性', male: '男性', neutral: '中立', change: '呼びかけの形' },
    ko: { female: '여성', male: '남성', neutral: '중립', change: '호칭 형태' },
    zh: { female: '女性', male: '男性', neutral: '中性', change: '称呼形式' },
  };

  const GENDER_RTL_LANGS = new Set(['he', 'ar', 'fa', 'ur']);

  /** Short form for the button itself; the menu shows the full word. */
  const GENDER_SHORT_LABELS = GENDER_LABELS;

  function _genderIconSvg(gender) {
    const paths = GENDER_ICON_PATHS[gender] || GENDER_ICON_PATHS.neutral;
    return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" '
      + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
  }

  function _genderShortLabel(gender) {
    const lang = _genderPageLang();
    const set = GENDER_SHORT_LABELS[lang] || GENDER_SHORT_LABELS.en;
    return set[gender] || GENDER_SHORT_LABELS.en[gender] || '';
  }

  /**
   * The language the widget must speak: the one we are DELIVERING right now. That is the language
   * whose texts and gender forms are on the page, so it is the language the visitor is reading —
   * <html lang> is only a hint, and on the polygon it stayed 'ru' while the page showed Hebrew.
   */
  function _genderPageLang() {
    const delivered = _normalizeLang(_genderWidget.lang || _appliedLang || '');
    if (delivered) return delivered;
    const htmlLang = (document.documentElement.lang || '').slice(0, 2).toLowerCase();
    if (htmlLang) return htmlLang;
    return (navigator.language || 'en').slice(0, 2).toLowerCase();
  }

  function _normalizeLang(lang) {
    return String(lang || '').toLowerCase().split('-')[0];
  }

  function _isHonorificBundleEntry(item) {
    return item?.micro_type === 'honorific' && !!item?.variants?.neutral;
  }

  function _bundleHasHonorificVariants(genderBundle) {
    if (!genderBundle?.texts || typeof genderBundle.texts !== 'object') return false;
    return Object.values(genderBundle.texts).some(_isHonorificBundleEntry);
  }

  function _shouldShowGenderWidgetForLang(lang, widgetConfig, genderBundle) {
    const normalizedLang = _normalizeLang(lang);
    const mode = widgetConfig?.visibility_mode || 'supported_languages_only';
    const enabledLanguages = Array.isArray(widgetConfig?.enabled_languages)
      ? widgetConfig.enabled_languages.map(_normalizeLang)
      : ['he', 'ru', 'ar'];

    if (normalizedLang === 'en') {
      if (mode === 'all_languages') {
        if (!widgetConfig?.english_micro_enabled || widgetConfig?.english_micro_mode !== 'honorifics') {
          return false;
        }
        return _bundleHasHonorificVariants(genderBundle);
      }
      return Boolean(
        widgetConfig?.english_micro_enabled &&
        widgetConfig?.english_micro_mode === 'honorifics' &&
        _bundleHasHonorificVariants(genderBundle)
      );
    }

    if (mode === 'all_languages') return true;

    if (mode === 'manual_languages') {
      return enabledLanguages.includes(normalizedLang);
    }

    return enabledLanguages.includes(normalizedLang);
  }

  /**
   * A project's own labels win for the language they were written for; ours cover every language
   * the product processes. Falling back to English is the last resort, not the second one — an
   * English word on a Hebrew page is what the owner was looking at.
   */
  function _genderLabels(widgetConfig) {
    const lang = _genderPageLang();
    const configured = widgetConfig?.labels?.[lang];
    const ours = GENDER_LABELS[lang];
    return {
      ...(GENDER_LABELS.en),
      ...(ours || {}),
      ...(configured || {}),
    };
  }

  function _genderIsRtl() {
    return GENDER_RTL_LANGS.has(_genderPageLang());
  }

  function _renderGenderTemplate(template, tokens, gender) {
    if (!template) return '';
    return template.replace(/\{\{(g\d+)\}\}/g, (_, key) => {
      const token = tokens?.[key];
      if (!token) return '';
      return token[gender] || token.neutral || token.male || token.female || '';
    });
  }

  function _renderGenderEntry(item, gender) {
    if (_isHonorificBundleEntry(item)) {
      const variants = item.variants;
      const template = item.template || '';
      if (template && /\{\{g\d+\}\}/.test(template)) {
        return _renderGenderTemplate(template, { g1: variants }, gender);
      }
      return variants[gender] || variants.neutral || item.neutral || '';
    }
    return _renderGenderTemplate(item.template, item.tokens, gender);
  }

  function _escapeCssAttr(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function _findGenderDomTarget(binding) {
    if (!binding) return null;
    const selectors = [
      binding.selector,
      binding.stable_selector,
      binding.dom_path,
      binding.context_key ? `[data-ytng-context-key="${_escapeCssAttr(binding.context_key)}"]` : null,
    ].filter(Boolean);

    for (const sel of selectors) {
      try {
        const nodes = document.querySelectorAll(sel);
        if (nodes.length === 1) return nodes[0];
        if (nodes.length > 1 && binding.context_key) {
          const filtered = Array.from(nodes).filter((n) =>
            n.getAttribute('data-ytng-context-key') === binding.context_key
          );
          if (filtered.length === 1) return filtered[0];
        }
      } catch (_) {}
    }
    return null;
  }

  /**
   * Writes into an EXISTING text node, never onto the element.
   *
   * `element.textContent = x` removes the element's children and creates a NEW text node.
   * React, Vue and Svelte all keep a direct reference to the node they rendered; the next update
   * writes to a node that is no longer in the document, or removes a child that is no longer
   * there, and a framework that cannot find its own node unmounts the tree — a white page on the
   * customer's site, caused by us. Mutating an existing text node keeps the node identity, which
   * is why the delivery pass never had this problem and this one could.
   *
   * An element with no text node to write into is left alone. A text we cannot place is a text
   * the customer keeps; it is never a reason to rebuild their DOM.
   *
   * Возвращает узел, в который написали (или null): по нему зовущий ставит метку — метка живёт на
   * РОДИТЕЛЕ этого узла, а он может быть глубже, чем `el`.
   */
  function _setElementText(el, text, textNodeIndex) {
    if (!el) return null;
    const idx = Number.isInteger(textNodeIndex) ? textNodeIndex : 0;
    const textNodes = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) textNodes.push(node);
    const target = textNodes[idx] || (textNodes.length === 1 ? textNodes[0] : null);
    if (target) target.textContent = text;
    return target || null;
  }

  const GENDER_FALLBACK_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

  /** Every text this entry may currently show on the page (source + all renders). */
  function _genderFallbackCandidates(item) {
    const out = new Set();
    const push = (value) => {
      const s = String(value == null ? '' : value).trim();
      if (s) out.add(s);
    };
    push(item.source_text);
    push(item.neutral);
    GENDER_OPTION_ORDER.forEach((g) => push(_renderGenderEntry(item, g)));
    return out;
  }

  /** Fallback DOM binding: selector bindings rely on data-ytng-context-key /
   *  stable selectors, which real customer pages usually lack — locate the
   *  text node by exact text match instead (same idea as _applyTranslations). */
  function _findGenderTextNode(item) {
    if (!document.body) return null;
    const candidates = _genderFallbackCandidates(item);
    if (!candidates.size) return null;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || GENDER_FALLBACK_SKIP_TAGS.has(parent.tagName)) continue;
      const text = node.textContent.trim();
      if (text && candidates.has(text)) return node;
    }
    return null;
  }

  function _countGenderApplicableTargets(genderBundle) {
    if (!genderBundle?.texts) return 0;
    let count = 0;
    for (const item of Object.values(genderBundle.texts)) {
      if (_findGenderDomTarget(item) || _findGenderTextNode(item)) count++;
    }
    return count;
  }

  function _applyGenderBundle(genderBundle, gender) {
    if (!genderBundle?.texts) return 0;
    let applied = 0;
    for (const item of Object.values(genderBundle.texts)) {
      try {
        const rendered = _renderGenderEntry(item, gender);
        if (!rendered) continue;
        // Метка переставляется и здесь. Гендерный проход идёт ПОСЛЕ доставки (run() зовёт
        // initGender после deliver), то есть в помеченном элементе он подменяет НАШ ЖЕ текст на
        // нашу же гендерную форму: метка от доставщика перестаёт совпадать, и следующий скан
        // собрал бы «Готова подключить первый сайт?» как авторский текст сайта. Инлайн-бутстрап
        // этот двухпроходный случай учитывал, основной снипет — нет.
        const el = _findGenderDomTarget(item);
        if (el) {
          _markPlacedTextNode(_setElementText(el, rendered, item.text_node_index));
          applied++;
          continue;
        }
        const textNode = _findGenderTextNode(item);
        if (textNode) {
          textNode.textContent = rendered;
          _markPlacedTextNode(textNode);
          applied++;
        }
      } catch (_) {
        // One unplaceable text is one text the customer keeps, not a broken page.
      }
    }
    document.documentElement.setAttribute('data-ytng-gender', gender);
    return applied;
  }

  function _isMockGenderRuntimeAllowed(config) {
    const mock = window.__YTNG_MOCK_GENDER_RUNTIME__;
    if (!mock || typeof mock !== 'object') return false;

    if (config?.debug === true) return true;

    try {
      const { hostname, protocol } = window.location;
      if (protocol === 'file:') return true;
      if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
    } catch (_) {}

    const scriptTag = document.querySelector('script[data-ytng-debug]');
    const debugAttr = scriptTag?.getAttribute('data-ytng-debug');
    if (debugAttr === '1' || debugAttr === 'true') return true;

    return false;
  }

  function _readMockGenderRuntime() {
    const mock = window.__YTNG_MOCK_GENDER_RUNTIME__;
    if (!mock || typeof mock !== 'object') return null;
    return {
      enabled: mock.enabled !== false,
      not_modified: false,
      version: mock.version != null ? mock.version : 1,
      config: mock.config || { default_gender: 'neutral' },
      bundle: mock.bundle || null,
    };
  }

  async function _fetchGenderRuntime(config, lang) {
    if (_isMockGenderRuntimeAllowed(config)) {
      return _readMockGenderRuntime();
    }

    const versionKey = STORAGE_PREFIX + `gender_bundle_v_${lang}`;
    // Storage can be blocked outright (a SecurityError on the accessor itself); that is a
    // first-time visitor, not a broken page.
    let currentVersion = null;
    try { currentVersion = localStorage.getItem(versionKey); } catch (_) {}

    try {
      const res = await fetch(resolveGenderRuntimeUrl(config), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Ytng-Key': config.apiKey,
          'X-Ytng-Version': SCRIPT_VERSION,
        },
        body: JSON.stringify({
          project_id: config.projectId,
          language: lang,
          current_version: currentVersion ? Number(currentVersion) : null,
        }),
      });
      // 503 means the platform could not READ the entitlement or the bundle — it decided
      // nothing, so the caller must not memo it as "this project has no gender module".
      if (res.status === 503) return { enabled: false, decided: false };
      if (!res.ok) return { enabled: false, decided: true, status: res.status };
      return await res.json();
    } catch (_) {
      return null;
    }
  }

  const _genderWidget = {
    bundle: null,
    config: null,
    activeGender: 'neutral',
    host: null,
    shadow: null,
    root: null,
    runtimeConfig: null,
    open: false,
    pos: null,
    suppressClick: false,
    outsideHandler: null,
    escapeHandler: null,
    resizeHandler: null,
    lang: null,
    // What applyCachedGenderImmediately put on the page before the runtime answered, so a
    // refusal or a hidden language can take it off again.
    prePainted: null,
  };

  /**
   * A menu that only closes by choosing something is a trap: outside click and Escape close it,
   * and both listeners come off the document the moment it closes — a page must not carry
   * handlers of ours for a menu that is not on screen.
   */
  function _detachGenderGlobalHandlers() {
    if (_genderWidget.outsideHandler) {
      document.removeEventListener('pointerdown', _genderWidget.outsideHandler, true);
      _genderWidget.outsideHandler = null;
    }
    if (_genderWidget.escapeHandler) {
      document.removeEventListener('keydown', _genderWidget.escapeHandler, true);
      _genderWidget.escapeHandler = null;
    }
  }

  function _closeGenderMenu() {
    if (!_genderWidget.open) return;
    _genderWidget.open = false;
    _detachGenderGlobalHandlers();
    _renderGenderWidget(_genderWidget.config, _genderWidget.bundle, _genderWidget.runtimeConfig);
  }

  function _attachGenderGlobalHandlers() {
    _detachGenderGlobalHandlers();
    if (!_genderWidget.open) return;

    _genderWidget.outsideHandler = (ev) => {
      const host = _genderWidget.host;
      if (!host) return;
      const path = ev.composedPath ? ev.composedPath() : [];
      if (host.contains(ev.target) || path.indexOf(host) >= 0) return;
      _closeGenderMenu();
    };
    document.addEventListener('pointerdown', _genderWidget.outsideHandler, true);

    _genderWidget.escapeHandler = (ev) => {
      if (ev.key === 'Escape') _closeGenderMenu();
    };
    document.addEventListener('keydown', _genderWidget.escapeHandler, true);
  }

  /**
   * Anything a visitor can trigger in our widget is wrapped. A click on our control must never
   * surface as an error on the customer's page: if our own code is broken, the page keeps the
   * text it has and the widget stops reacting. That is the worst outcome we allow ourselves.
   */
  function _guard(label, fn) {
    return function guarded(...args) {
      try {
        return fn.apply(this, args);
      } catch (err) {
        try { console.warn('[Ytng] ' + label + ' failed, page left as is:', err && err.message); } catch (_) {}
        return undefined;
      }
    };
  }

  function _setGenderChoiceUnguarded(value, runtimeConfig) {
    const widgetConfig = _genderWidget.config || {};
    const gender = value || 'neutral';
    const remember = widgetConfig.remember_choice !== false;

    if (remember) {
      try {
        localStorage.setItem(_genderStorageKey(runtimeConfig.projectId), gender);
      } catch (_) {}
    }

    _genderWidget.activeGender = gender;
    document.documentElement.setAttribute('data-ytng-gender', gender);
    if (_genderWidget.bundle) _applyGenderBundle(_genderWidget.bundle, gender);
    _renderGenderWidget(widgetConfig, _genderWidget.bundle, runtimeConfig);
  }

  const _setGenderChoice = _guard('gender choice', _setGenderChoiceUnguarded);

  /** Takes the widget off the page entirely — used before a language switch rebuilds it. */
  function _destroyGenderWidget() {
    _detachGenderGlobalHandlers();
    if (_genderWidget.host?.parentNode) {
      _genderWidget.host.parentNode.removeChild(_genderWidget.host);
    }
    _genderWidget.host = null;
    _genderWidget.shadow = null;
    _genderWidget.root = null;
    _genderWidget.open = false;
  }

  // Female, male, neutral: the two gendered forms first, the "no preference" option last.
  const GENDER_WIDGET_ORDER = ['female', 'male', 'neutral'];

  function _genderResolveTheme(widgetConfig) {
    const theme = widgetConfig?.theme || 'auto';
    if (theme === 'brand') return widgetConfig?.brand_color ? 'brand' : 'light';
    if (theme === 'auto') {
      try {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      } catch (_) {
        return 'light';
      }
    }
    return theme === 'dark' ? 'dark' : 'light';
  }

  /**
   * Small on purpose. 36px circles with coloured rings read as three buttons demanding
   * attention; this control is a preference, not a call to action — the owner's word for the
   * first attempt was «уебанские». A 26px segmented pill (30 on touch, where the minimum comfortable
   * target is larger) sits in the corner without competing with the page.
   */
  function _genderButtonPx(widgetConfig) {
    const compact = widgetConfig?.button_size === 'compact';
    const mobile = window.innerWidth < 768;
    if (compact) return mobile ? 26 : 22;
    return mobile ? 30 : 26;
  }

  /**
   * "Top right" must not mean "on top of the customer's logo".
   *
   * A default that ships to every site cannot know how tall the header is, but the page can be
   * asked: an element pinned to the top of the viewport reports its own bottom edge. The rail
   * sits just below the lowest of them. Nothing pinned — the ordinary case — and it sits at the
   * top margin.
   */
  function _genderTopOffsetPx() {
    let bottom = 0;
    try {
      const nodes = document.body
        ? document.body.querySelectorAll('header, nav, [class*="header"], [class*="navbar"]')
        : [];
      for (const el of nodes) {
        const cs = window.getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        const rect = el.getBoundingClientRect();
        if (rect.top > 4 || rect.height > 160 || rect.width < window.innerWidth * 0.5) continue;
        bottom = Math.max(bottom, rect.bottom);
      }
    } catch (_) {}
    return Math.round(Math.min(bottom, 160)) + 14;
  }

  /**
   * Where the control goes, and why it is one button.
   *
   * Three separate placements have now been wrong on the owner's own page: bottom right («в жопе
   * какой то внизу, что их не видно»), then a three-segment rail at the top right, which landed
   * next to the site's own language switcher («кнопки виджета заходят на элементы сайта»). No
   * fixed corner is safe: a corner belongs to whoever the site put there — a chat bubble, a
   * cookie bar, its own switcher.
   *
   * So: ONE button, on the right edge at the vertical middle — the emptiest strip on almost any
   * layout, and away from both the header and the footer — nudged down if something of the
   * site's own is already sitting there, and DRAGGABLE, because the visitor can see what we
   * cannot. Where they drop it is remembered per site in their own browser. The three forms live
   * in a menu the button opens.
   */
  const GENDER_POS_KEY = STORAGE_PREFIX + 'widget_pos_';

  function _genderPosStorageKey(runtimeConfig) {
    return GENDER_POS_KEY + (runtimeConfig?.projectId || 'default');
  }

  function _readGenderPos(runtimeConfig) {
    try {
      const raw = localStorage.getItem(_genderPosStorageKey(runtimeConfig));
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) return parsed;
    } catch (_) {}
    return null;
  }

  function _writeGenderPos(runtimeConfig, pos) {
    try {
      localStorage.setItem(_genderPosStorageKey(runtimeConfig), JSON.stringify(pos));
    } catch (_) {}
  }

  /**
   * window.innerWidth is 0 in a browser that has not laid out yet, and in a hidden frame. Placing
   * against a zero viewport pins the button to the top-left corner — measured in the pane, where
   * the widget landed at 8,8 with the page a thousand pixels wide. Fall back to the document, and
   * only then to a sane desktop guess.
   */
  function _viewport() {
    const width = window.innerWidth || document.documentElement?.clientWidth || 1024;
    const height = window.innerHeight || document.documentElement?.clientHeight || 768;
    return { width, height };
  }

  function _clampGenderPos(pos, size) {
    const margin = 8;
    const { width, height } = _viewport();
    const maxLeft = Math.max(margin, width - size - margin);
    const maxTop = Math.max(margin, height - size - margin);
    return {
      left: Math.min(Math.max(pos.left, margin), maxLeft),
      top: Math.min(Math.max(pos.top, margin), maxTop),
    };
  }

  /** Is the point already taken by something the SITE pinned there? */
  function _pointIsBusy(x, y) {
    try {
      const el = document.elementFromPoint(x, y);
      if (!el || el === document.body || el === document.documentElement) return false;
      if (el.id === 'ytng-gender-widget-host' || el.closest?.('#ytng-gender-widget-host')) return false;
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        const position = getComputedStyle(node).position;
        if (position === 'fixed' || position === 'sticky') return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * Default placement: right edge, vertical middle, stepping down past anything fixed the site
   * already has there. Bounded — six steps and we stop, because a page that is fixed everywhere
   * is a page where the visitor drags the button themselves.
   */
  /**
   * On a right-to-left page the whole control mirrors, position included.
   *
   * A Hebrew or Arabic layout puts its own furniture on the left — the reading eye starts at the
   * right, and a floating control on the right edge sits in the middle of the sentence. The owner,
   * looking at the Hebrew view: «в ивритской версии виджет тоже должен быть RTL». So the default
   * side is the left edge there, the menu text starts from the right, and the icon sits after the
   * word rather than before it.
   *
   * A project that pinned a side explicitly (top_left / bottom_right …) is still obeyed, and so is
   * a position the visitor dragged the button to.
   */
  function _defaultGenderPos(size, position) {
    const margin = 16;
    const { width, height } = _viewport();
    const pinned = String(position || '');
    const mirrorToLeft = _genderIsRtl() && !pinned.endsWith('_right');
    const left = pinned.endsWith('_left') || mirrorToLeft
      ? margin
      : Math.max(margin, width - size - margin);
    let top = Math.round((height - size) / 2);
    for (let step = 0; step < 6; step += 1) {
      if (!_pointIsBusy(left + size / 2, top + size / 2)) break;
      top += size + 12;
      if (top + size > height - margin) {
        top = Math.round((height - size) / 2);
        break;
      }
    }
    return _clampGenderPos({ left, top }, size);
  }

  function _genderWidgetStyles(widgetConfig) {
    const theme = _genderResolveTheme(widgetConfig);
    const size = _genderButtonPx(widgetConfig);
    const iconPx = Math.round(size * 0.5);
    const vars = theme === 'dark'
      ? `--ytng-bg:rgba(24,24,28,0.86);--ytng-fg:#f2f2f5;--ytng-border:rgba(255,255,255,0.14);--ytng-shadow:0 6px 18px rgba(0,0,0,0.40);--ytng-hover:rgba(255,255,255,0.10);`
      : `--ytng-bg:rgba(255,255,255,0.90);--ytng-fg:#18181b;--ytng-border:rgba(18,18,24,0.10);--ytng-shadow:0 6px 18px rgba(18,18,24,0.14);--ytng-hover:rgba(18,18,24,0.05);`;
    return `
      :host { all: initial; }
      /*
       * The palette used to be appended to the END of this stylesheet as bare declarations,
       * outside any selector, sitting at stylesheet top level. That is invalid CSS: the parser
       * drops it, every var() below resolved to nothing, and the widget rendered as bare glyphs
       * with no background, no border and no shadow — "кнопки виджета практически не видно на
       * синем фоне". Declared on the widget root, where the buttons inherit them.
       */
      .ytng-gender-widget {
        ${vars}
        position: fixed;
        z-index: ${GENDER_WIDGET_Z};
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
        direction: ${_genderIsRtl() ? 'rtl' : 'ltr'};
        touch-action: none;
      }
      .ytng-gender-toggle {
        width: ${size}px;
        height: ${size}px;
        border-radius: 999px;
        border: 1px solid var(--ytng-border);
        background: var(--ytng-bg);
        color: var(--ytng-tone);
        box-shadow: var(--ytng-shadow);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        cursor: grab;
        -webkit-backdrop-filter: saturate(1.3) blur(10px);
        backdrop-filter: saturate(1.3) blur(10px);
        transition: transform 120ms ease, box-shadow 120ms ease;
      }
      .ytng-gender-toggle:hover { transform: scale(1.06); }
      .ytng-gender-toggle:active { cursor: grabbing; }
      .ytng-gender-toggle:focus-visible { outline: 2px solid var(--ytng-tone); outline-offset: 2px; }
      .ytng-gender-toggle svg { width: ${iconPx}px; height: ${iconPx}px; display: block; }
      .ytng-gender-menu {
        position: absolute;
        display: none;
        flex-direction: column;
        gap: 2px;
        padding: 4px;
        border-radius: 12px;
        background: var(--ytng-bg);
        border: 1px solid var(--ytng-border);
        box-shadow: var(--ytng-shadow);
        -webkit-backdrop-filter: saturate(1.3) blur(10px);
        backdrop-filter: saturate(1.3) blur(10px);
      }
      .ytng-gender-menu.is-open { display: flex; }
      .ytng-gender-option {
        display: flex;
        align-items: center;
        gap: 8px;
        padding-block: 6px;
        padding-inline: 8px 10px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--ytng-fg);
        font-family: inherit;
        font-size: 12px;
        font-weight: 550;
        letter-spacing: 0.01em;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        /* start, not left: on a Hebrew page the row reads from the right. */
        text-align: start;
      }
      .ytng-gender-option svg { width: 14px; height: 14px; display: block; flex: none; color: var(--ytng-tone); }
      .ytng-gender-option:hover { background: var(--ytng-hover); }
      .ytng-gender-option[aria-checked="true"] { background: var(--ytng-tone); color: #ffffff; }
      .ytng-gender-option[aria-checked="true"] svg { color: #ffffff; }
      .ytng-gender-hint {
        padding: 4px 10px 6px;
        font-size: 10px;
        line-height: 1.3;
        opacity: 0.55;
        color: var(--ytng-fg);
        white-space: nowrap;
      }
    `;
  }

  function _positionGenderMenu(menu, size) {
    const pos = _genderWidget.pos || { left: 0, top: 0 };
    const { width, height } = _viewport();
    const openLeft = pos.left > width / 2;
    const openUp = pos.top > height / 2;
    menu.style[openLeft ? 'right' : 'left'] = `${size + 8}px`;
    menu.style[openUp ? 'bottom' : 'top'] = '0px';
  }

  function _applyGenderWidgetPos() {
    const root = _genderWidget.root;
    if (!root || !_genderWidget.pos) return;
    root.style.left = `${_genderWidget.pos.left}px`;
    root.style.top = `${_genderWidget.pos.top}px`;
  }

  /**
   * Drag on the button itself. A press that never moves more than three pixels is a click and
   * opens the menu; anything further is a move, and the click that follows a move is swallowed.
   */
  function _watchGenderViewport(size) {
    if (_genderWidget.resizeHandler) return;
    _genderWidget.resizeHandler = () => {
      if (!_genderWidget.pos) return;
      _genderWidget.pos = _clampGenderPos(_genderWidget.pos, size);
      _applyGenderWidgetPos();
    };
    window.addEventListener('resize', _genderWidget.resizeHandler);
  }

  function _makeGenderDraggable(toggle, size, runtimeConfig) {
    let startX = 0;
    let startY = 0;
    let origin = null;
    let moved = false;

    const onMove = (ev) => {
      if (!origin) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      moved = true;
      _genderWidget.pos = _clampGenderPos({ left: origin.left + dx, top: origin.top + dy }, size);
      _applyGenderWidgetPos();
    };

    const onUp = () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      if (moved) {
        _writeGenderPos(runtimeConfig, _genderWidget.pos);
        _genderWidget.suppressClick = true;
        setTimeout(() => { _genderWidget.suppressClick = false; }, 0);
      }
      origin = null;
    };

    toggle.addEventListener('pointerdown', (ev) => {
      startX = ev.clientX;
      startY = ev.clientY;
      origin = { ...(_genderWidget.pos || { left: 0, top: 0 }) };
      moved = false;
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
    });
  }

  function _renderGenderWidget(widgetConfig, genderBundle, runtimeConfig) {
    if (!widgetConfig || !genderBundle) return;

    const labels = _genderLabels(widgetConfig);
    const active = _genderWidget.activeGender || widgetConfig.default_gender || 'neutral';
    const size = _genderButtonPx(widgetConfig);

    if (!_genderWidget.host) {
      const host = document.createElement('div');
      host.id = 'ytng-gender-widget-host';
      host.setAttribute('data-ytng-widget', 'gender');
      document.body.appendChild(host);
      _genderWidget.host = host;
      _genderWidget.shadow = host.attachShadow({ mode: 'open' });
    }
    if (!_genderWidget.pos) {
      const stored = _readGenderPos(runtimeConfig);
      _genderWidget.pos = stored
        ? _clampGenderPos(stored, size)
        : _defaultGenderPos(size, widgetConfig.position);
    }

    const shadow = _genderWidget.shadow;
    shadow.innerHTML = '';

    const style = document.createElement('style');
    style.textContent = _genderWidgetStyles(widgetConfig);
    shadow.appendChild(style);

    const root = document.createElement('div');
    root.className = 'ytng-gender-widget';
    root.setAttribute('data-theme', _genderResolveTheme(widgetConfig));
    root.style.setProperty('--ytng-tone', GENDER_TONES[active] || GENDER_TONES.neutral);
    _genderWidget.root = root;
    _applyGenderWidgetPos();

    const menu = document.createElement('div');
    menu.className = 'ytng-gender-menu' + (_genderWidget.open ? ' is-open' : '');
    menu.setAttribute('role', 'radiogroup');
    menu.setAttribute('aria-label', labels.change || 'Change address form');

    GENDER_WIDGET_ORDER.forEach((gender) => {
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'ytng-gender-option';
      opt.setAttribute('role', 'radio');
      opt.setAttribute('data-gender', gender);
      opt.setAttribute('aria-checked', active === gender ? 'true' : 'false');
      opt.style.setProperty('--ytng-tone', GENDER_TONES[gender] || GENDER_TONES.neutral);
      opt.innerHTML = _genderIconSvg(gender);
      const label = document.createElement('span');
      label.textContent = labels[gender] || _genderShortLabel(gender) || gender;
      opt.appendChild(label);
      opt.addEventListener('click', (ev) => {
        ev.stopPropagation();
        _genderWidget.open = false;
        _setGenderChoice(gender, runtimeConfig);
      });
      menu.appendChild(opt);
    });

    const hint = document.createElement('div');
    hint.className = 'ytng-gender-hint';
    hint.textContent = labels.drag || GENDER_DRAG_HINTS[_genderPageLang()] || GENDER_DRAG_HINTS.en;
    menu.appendChild(hint);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ytng-gender-toggle';
    toggle.setAttribute('aria-haspopup', 'true');
    toggle.setAttribute('aria-expanded', _genderWidget.open ? 'true' : 'false');
    toggle.setAttribute('aria-label', labels.change || 'Change address form');
    if (widgetConfig.show_tooltip !== false) toggle.title = labels[active] || labels.change || '';
    toggle.innerHTML = _genderIconSvg(active);
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (_genderWidget.suppressClick) return;
      _genderWidget.open = !_genderWidget.open;
      _renderGenderWidget(widgetConfig, genderBundle, runtimeConfig);
      if (_genderWidget.open) _attachGenderGlobalHandlers();
      else _detachGenderGlobalHandlers();
    });
    _makeGenderDraggable(toggle, size, runtimeConfig);
    _watchGenderViewport(size);

    root.appendChild(menu);
    root.appendChild(toggle);
    shadow.appendChild(root);
    _positionGenderMenu(menu, size);
    if (_genderWidget.open) _attachGenderGlobalHandlers();
  }

  // Whether a site gets the gender widget is a TARIFF question, and the platform is the only
  // one who can answer it — getYtGenderRuntime already refuses (403 gender_module_not_enabled)
  // for any project without the entitlement. A site's hardcoded data-mode string cannot know
  // that: the polygon's tag says "collect,deliver" and its workspace is business_plus with
  // gender_forms active, so the module was invisible for reasons entirely unrelated to
  // whether it was paid for. Delivering is opting into what the platform delivers.
  //
  // The cost of asking is bounded by a per-tab memo of the refusal, so a project without the
  // module makes ONE request per tab, not one per page view. It is deliberately not
  // localStorage: switching the module on must show up on the visitor's next tab, not after
  // a cache expiry nobody can find.
  const GENDER_DISABLED_MEMO = STORAGE_PREFIX + 'gender_disabled';

  function _genderMemoKey(config, lang) {
    return `${GENDER_DISABLED_MEMO}:${config.projectId}:${lang}`;
  }

  function _genderKnownDisabled(config, lang) {
    try { return sessionStorage.getItem(_genderMemoKey(config, lang)) === '1'; } catch (_) { return false; }
  }

  function _rememberGenderDisabled(config, lang) {
    try { sessionStorage.setItem(_genderMemoKey(config, lang), '1'); } catch (_) {}
  }

  // Since 2026-10-06 the tag's mode list plays no part at all: whether the widget is on, and
  // with which words, corner and languages, is the runtime config the server returns for this
  // key and site (entitlement + the project's own settings). A customer never types a mode
  // for it; the per-tab memo above keeps the cost of asking to one request per tab.
  function _genderModeAllowed(_config) {
    return true;
  }

  function _genderCacheKeys(lang) {
    return {
      bundle: STORAGE_PREFIX + `gender_bundle_${lang}`,
      version: STORAGE_PREFIX + `gender_bundle_v_${lang}`,
      config: STORAGE_PREFIX + `gender_config_${lang}`,
    };
  }

  function _readCachedGenderJson(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function _readStoredGender(config) {
    try { return localStorage.getItem(_genderStorageKey(config.projectId)); } catch (_) { return null; }
  }

  function _forgetGenderCache(keys) {
    try {
      localStorage.removeItem(keys.bundle);
      localStorage.removeItem(keys.version);
      localStorage.removeItem(keys.config);
    } catch (_) {}
  }

  /**
   * Take the pre-painted form back off the page.
   *
   * The cache paints the returning visitor's form before the network answers; when the
   * answer is "no widget here" — the plan lost the module, the owner switched it off, the
   * language is gated — the gendered copy must not stay. It did: the page kept the feminine
   * text with no control to change it, on every view, for as long as the cache lived. The
   * neutral form is the bundle's own, so the text goes back the way it was delivered.
   */
  function _undoGenderPrePaint() {
    const painted = _genderWidget.prePainted;
    _genderWidget.prePainted = null;
    if (!painted) return;
    try { _applyGenderBundle(painted.bundle, 'neutral'); } catch (_) {}
    try { document.documentElement.removeAttribute('data-ytng-gender'); } catch (_) {}
  }

  async function initGender(config) {
    if (!_genderModeAllowed(config)) return;

    _destroyGenderWidget();

    const lang = config.activeLang || _detectUserLang(config) || config.baseLang;
    if (!lang) return;
    // Remembered so the control speaks the language it was built for, whatever <html lang> says.
    _genderWidget.lang = _normalizeLang(lang);
    if (_genderKnownDisabled(config, lang)) return;

    const keys = _genderCacheKeys(lang);
    let runtime = await _fetchGenderRuntime(config, lang);
    if (!runtime || runtime.decided === false) {
      // The runtime could not be reached at all (network, a blocked request), or it answered
      // 503 — it could not READ the entitlement or the bundle and decided nothing. Both are
      // the same "could not decide": the page must not break, and a visitor this browser
      // already knows must not lose the control. Serve the last bundle and config we kept,
      // if any; otherwise nothing — and nothing is remembered, so the next view asks again.
      const cachedConfig = _readCachedGenderJson(keys.config);
      const cachedBundle = _readCachedGenderJson(keys.bundle);
      if (!cachedConfig || !cachedBundle) { _undoGenderPrePaint(); return; }
      runtime = { enabled: true, not_modified: true, config: cachedConfig };
    }
    if (runtime.enabled === false) {
      // A decision ('not entitled', 'widget disabled', 'no gendered texts') is worth
      // remembering for this tab, and it voids what this browser kept: the cached bundle and
      // config would otherwise paint the visitor's form before every later view, with no
      // control to change it, long after the module was gone.
      _rememberGenderDisabled(config, lang);
      _forgetGenderCache(keys);
      _undoGenderPrePaint();
      return;
    }

    const widgetConfig = runtime.config || { default_gender: 'neutral' };
    // The config travels with the bundle: the next view applies the visitor's form from the
    // cache before any network (applyCachedGenderImmediately), and an unreachable runtime
    // still has something to show.
    try { localStorage.setItem(keys.config, JSON.stringify(widgetConfig)); } catch (_) {}
    let genderBundle = runtime.bundle || null;

    if (runtime.not_modified) {
      genderBundle = _readCachedGenderJson(keys.bundle);
    } else if (genderBundle) {
      try {
        localStorage.setItem(keys.bundle, JSON.stringify(genderBundle));
        if (runtime.version != null) {
          localStorage.setItem(keys.version, String(runtime.version));
        }
      } catch (_) {}
    }

    if (!_shouldShowGenderWidgetForLang(lang, widgetConfig, genderBundle)) {
      if (config.debug) console.debug('[Ytng] Gender widget hidden: language gate', lang, widgetConfig.visibility_mode);
      _undoGenderPrePaint();
      return;
    }

    const textCount = Object.keys(genderBundle?.texts || {}).length;
    if (!textCount) { _undoGenderPrePaint(); return; }

    const storedGender = _readStoredGender(config);
    const activeGender = storedGender || widgetConfig.default_gender || 'neutral';

    _genderWidget.bundle = genderBundle;
    _genderWidget.config = widgetConfig;
    _genderWidget.runtimeConfig = config;
    _genderWidget.activeGender = activeGender;

    _applyGenderBundle(genderBundle, activeGender);
    // The fresh bundle has replaced whatever the cache painted; nothing is left to undo.
    _genderWidget.prePainted = null;

    const applicable = _countGenderApplicableTargets(genderBundle);
    if (applicable < 1) {
      if (config.debug) console.debug('[Ytng] Gender widget hidden: no DOM targets');
      return;
    }

    _renderGenderWidget(widgetConfig, genderBundle, config);
  }

  // ─── Init ────────────────────────────────────────────────────────────────────

  /**
   * The retired overlay's cache in the visitor's browser — deleted on every load, and the page
   * view it already changed is ended with one reload.
   *
   * The receiver's 410 stops the 1.7.0 tag from FETCHING a translation bundle, but it cannot
   * stop a cache. The 1.7.0 install code carries an INLINE bootstrap, pasted into the customer's
   * own HTML, that reads `__ytng_bundle_translation_<lang>` from localStorage and puts the cached
   * texts over the page before this file even arrives, then keeps doing it for every node the
   * site renders later (a MutationObserver that lives as long as the page). Measured by the
   * review of #441: a returning visitor of a 1.7.0-tagged site (LeadMachine) kept seeing our
   * texts over the page after the deploy, on every visit, with no expiry. The customer's HTML
   * cannot be edited from here — the cabinet marks the tag outdated and hands out the
   * replacement — so this script does the two things it can:
   *
   *   1. it deletes the cache the stale bootstrap reads, so from the next page load that
   *      bootstrap finds nothing (the Gender cache, `gender_bundle_*`, is the widget's and stays);
   *   2. when that bootstrap has ALREADY put cached texts over this very page view — the page
   *      carries `data-ytng-lang` or a `by_ytng_` mark that only a delivery writes — it reloads
   *      the page once. The cache is gone by then, so the reloaded page shows the site's own
   *      texts; without the reload a single-page app would keep showing the overlay for the whole
   *      session. The bundle hashes the ORIGINAL text, so the overlay cannot be undone in place.
   *
   * The reload cannot loop: it needs a cache key to have been deleted (a second load finds none)
   * and it is remembered for the tab in sessionStorage; a tab that cannot remember does not
   * reload. A scan session never reloads: the old bootstrap exits first thing there, so nothing
   * was overlaid, and the scanner's window must stay in the scanner's hands.
   *
   * @param {{ scanSession?: boolean }} [options]
   * @returns {{ removed: number, overlaid: boolean, reloaded: boolean }}
   *   removed — how many cache keys were deleted (0 on a clean browser);
   *   overlaid — the page view carried the old overlay's marks; reloaded — a reload was requested
   */
  const OVERLAY_RELOAD_FLAG = STORAGE_PREFIX + 'overlay_cache_purged';

  /** The same question init() answers in full below, asked before any config exists. */
  function isScanSessionUrl(options) {
    if (options?.scan === true || (typeof options?.scan === 'string' && options.scan)) return true;
    try { return /[?&]ytng_scan=/.test(window.location.search); } catch (_) { return false; }
  }

  function purgeRetiredOverlayCache(options) {
    let removed = 0;
    let overlaid = false;
    try {
      const prefix = STORAGE_PREFIX + 'bundle_translation_';
      const stale = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.indexOf(prefix) === 0) stale.push(key);
      }
      for (const key of stale) {
        localStorage.removeItem(key);
        removed += 1;
      }
    } catch (_) { /* storage blocked: nothing cached there either */ }
    try {
      const html = document.documentElement;
      overlaid = Boolean(html.hasAttribute('data-ytng-lang') || document.querySelector('[data-ytng^="by_ytng_"]'));
      html.removeAttribute('data-ytng-lang');
    } catch (_) {}
    let reloaded = false;
    if (removed > 0 && overlaid && !options?.scanSession) {
      try {
        if (sessionStorage.getItem(OVERLAY_RELOAD_FLAG) !== '1') {
          sessionStorage.setItem(OVERLAY_RELOAD_FLAG, '1');
          reloaded = true;
        }
      } catch (_) { /* no tab memory, no reload: a loop is worse than one stale view */ }
    }
    if (reloaded) {
      try { window.location.reload(); } catch (_) { reloaded = false; }
    }
    return { removed, overlaid, reloaded };
  }

  function init(options) {
    const scriptTag = document.currentScript || document.querySelector('script[data-key]');
    // First, before any config check: the stale overlay cache must go even when the tag is
    // misconfigured, or a broken tag would keep an old overlay alive forever. A view the old
    // bootstrap already changed is reloading now — nothing else may run on it: a collect pass
    // here would read our own cached texts as the site's, and the reload is on its way.
    const purged = purgeRetiredOverlayCache({ scanSession: isScanSessionUrl(options) });
    if (purged.reloaded) return;
    const profile = options?.profile || scriptTag?.getAttribute('data-profile') || 'standard';
    const onboardingExplore = options?.onboardingExplore === true
      || scriptTag?.getAttribute('data-onboarding-explore') === '1'
      || scriptTag?.getAttribute('data-onboarding-explore') === 'true';

    const legacyMode = parseListOption(options?.mode || scriptTag?.getAttribute('data-mode'));
    const mode = legacyMode.length ? legacyMode : ['collect'];

    const config = mergeScoutIntoConfig({
      apiKey:       options?.apiKey     || scriptTag?.getAttribute('data-key')          || '',
      projectId:    options?.projectId  || scriptTag?.getAttribute('data-project')       || '',
      collectUrl:   options?.collectUrl || scriptTag?.getAttribute('data-collect-url')   || '',
      profile,
      platform:     options?.platform   || scriptTag?.getAttribute('data-platform')    || '',
      mode,
      baseLang:     options?.baseLang   || scriptTag?.getAttribute('data-base-lang')     || 'en',
      targetLangs:  parseListOption(options?.targetLangs || scriptTag?.getAttribute('data-target-langs')),
      activeLang:   options?.activeLang || scriptTag?.getAttribute('data-active-lang')   || null,
      scanDepth:    options?.scanDepth  || scriptTag?.getAttribute('data-scan-depth')    || 'normal',
      forceRefresh: options?.forceRefresh || false,
      onboardingExplore,
      debug: options?.debug === true
        || scriptTag?.getAttribute('data-ytng-debug') === '1'
        || scriptTag?.getAttribute('data-ytng-debug') === 'true',
    }, scriptTag, options);

    if (!config.apiKey || !config.projectId) {
      console.warn('[Ytng] Missing apiKey or projectId. Script not initialized.');
      return;
    }

    /**
     * Walking the site is the scanner's job, and it happens in a scan session the owner starts
     * (ytng_scan in the URL, or init({scan: true})). An ordinary visit never walks: the walk's
     * "already done" flag lives in the visitor's own localStorage, so until 2026-08-17 every
     * first-time visitor ran the whole crawl in their own browser.
     *
     * A visit also never changes the page's texts (owner decision, 06.10.2026): texts are changed
     * in the site source. The visit collects and runs the Gender widget, nothing else.
     */
    /**
     * `?ytng_scan=<run id>` — the run sent this browser here to walk the site.
     *
     * The owner's rule: every session re-reads the whole site from scratch. So a scan session
     * throws away the two things a visitor's browser remembers — the "site already explored" flag
     * and the signature cache that mutes unchanged text — and forces every candidate to be sent.
     * Measured before this existed: clearing those two by hand turned the same reload from
     * 0 texts into 102, which is the difference between a measurement and a formality.
     *
     * A bare `?ytng_scan=1` is a manual session with no run behind it; anything else is the
     * pipeline run's id, and it travels with every batch so the waiting stage can count.
     */
    const scanToken = (() => {
      if (typeof options?.scan === 'string' && options.scan) return options.scan;
      try {
        const q = new URLSearchParams(window.location.search);
        const raw = (q.get('ytng_scan') || '').trim();
        if (!raw) return '';
        return raw === '1' || raw === 'true' ? 'manual' : raw;
      } catch (_) { return ''; }
    })();
    const isScanSession = options?.scan === true || Boolean(scanToken);

    if (isScanSession) {
      // The window must say what it is doing BEFORE it starts clicking through
      // the site by itself. The cabinet passes its own UI language along, since
      // the person watching is the owner, not a visitor.
      _mountScanBanner((() => {
        try {
          const q = new URLSearchParams(window.location.search);
          const asked = (q.get('ytng_scan_lang') || '').trim();
          if (asked) return asked;
        } catch (_) {}
        return (document.documentElement.getAttribute('lang') || navigator.language || 'en');
      })());
      window.__YTNG_SCAN_TOKEN__ = scanToken && scanToken !== 'manual' ? scanToken : null;
      // Секрет сессии — один раз из замыкания нашего браузера (см. _scanSecret).
      try {
        const once = window.__ytngScanSecretOnce;
        if (typeof once === 'function') _scanSecret = once() || null;
      } catch (_) { _scanSecret = null; }
      window.__YTNG_SCAN_PAGES__ = 0;
      window.__YTNG_SCAN_LOCALES__ = 0;
      try {
        localStorage.removeItem(exploreDoneKey(config.projectId));
        localStorage.removeItem(STORAGE_PREFIX + 'sigs');
      } catch (_) {}
      window.__YTNG_EXPLORE_DONE__ = false;
      config.forceRefresh = true;
      config.onboardingExplore = true;
    }

    const run = async () => {
      if (isScanSession) {
        // The scanner's page view: walk and collect — the texts it reads must be the site's
        // own, so not even the Gender widget runs here.
        if (config.onboardingExplore && !isExploreDone(config)) await exploreOnce(config);
        if (config.mode.includes('collect')) {
          const scan = collectScan(config);
          await scan.upload();
        }
        // Said before the window closes itself; when nobody opened it for us it
        // stays open, and this is the only signal the walk is over.
        _finishScanBanner();
        return;
      }

      // An ordinary visitor. Scan the DOM (cheap, and it must see the page before the gender
      // pass), then upload what was scanned without holding anything up. Nothing is put over
      // the page: texts are changed in the site source (owner decision, 06.10.2026).
      let pendingUpload = null;
      if (config.mode.includes('collect') && isExploreDone(config)) {
        const scan = collectScan(config);
        pendingUpload = scan.upload;
      }
      if (pendingUpload) {
        // Deliberately not awaited: nothing after this point depends on it, and a failed
        // upload is already reported by postCollectBatched.
        pendingUpload().catch((err) => {
          if (config.debug) console.debug('[Ytng] collect upload failed:', err?.message || err);
        });
      }
      // Not gated on an explicit 'gender' mode: the platform owns that decision (see
      // _genderModeAllowed). The widget is the only thing that acts in the visitor's browser.
      await initGender(config);
    };

    // 06.10.2026: there is no cached bundle to apply before paint and no language watcher —
    // the script never changes the page's texts. The Gender widget runs from run() below.
    /**
     * The visitor's chosen form, from what this browser already has.
     *
     * A returning visitor who picked the feminine form saw the neutral text for the length of
     * a network round trip on every page, then watched it change. The bundle and the widget
     * config are in localStorage from the last view, and the choice is too; so the gendered
     * text goes on synchronously, like the cached translation above, and the network refresh
     * in initGender re-renders only what changed. Neutral needs nothing: it is the delivered
     * text itself. Not in a scan session — the scanner must read the site's own text.
     */
    const applyCachedGenderImmediately = () => {
      if (isScanSession) return;
      const lang = config.activeLang || _detectUserLang(config) || config.baseLang;
      if (!lang) return;
      // This tab already heard "no widget here" for this language: nothing to pre-paint.
      if (_genderKnownDisabled(config, lang)) return;
      const keys = _genderCacheKeys(lang);
      const cachedConfig = _readCachedGenderJson(keys.config);
      const cachedBundle = _readCachedGenderJson(keys.bundle);
      if (!cachedConfig || cachedConfig.enabled === false || !cachedBundle) return;
      // The visitor's own choice, else the project's default form — the rule initGender
      // applies after the round trip. A project whose default is the feminine form used to
      // show neutral first and switch after the network on every view.
      const stored = _readStoredGender(config);
      const form = stored || cachedConfig.default_gender;
      if (form !== 'male' && form !== 'female') return;
      if (!_shouldShowGenderWidgetForLang(lang, cachedConfig, cachedBundle)) return;
      try {
        _applyGenderBundle(cachedBundle, form);
        _genderWidget.prePainted = { bundle: cachedBundle, gender: form };
      } catch (err) {
        if (config.debug) console.debug('[Ytng] cached gender apply failed:', err?.message || err);
      }
    };
    applyCachedGenderImmediately();

    // Run after DOM is ready
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run);
    } else {
      run();
    }
  }

  // ─── Public API ──────────────────────────────────────────────────────────────

  const Ytng = {
    init,
    exploreOnce,
    collect,
    initGender,
    _isProtected: isProtected,
    _hashText: hashText,
    _detectLanguage: detectLanguage,
    _extractCandidates: extractCandidates,
    _isExploreDone: isExploreDone,
    _normalizeRouteUrls: normalizeRouteUrls,
    // Метка с адресом — сборщик и доставщик обязаны читать её одинаково, поэтому обе
    // половины проверяются тестами на живом снипете, а не на копии логики.
    _buildYtngMark: buildYtngMark,
    _parseYtngMark: parseYtngMark,
    _sectionTypeIds: SECTION_TYPE_IDS,
    _sectionTypeId: sectionTypeId,
    _applyGenderBundle: _applyGenderBundle,
    _purgeRetiredOverlayCache: purgeRetiredOverlayCache,
  };

  // Auto-init if script has data-key attribute
  if (document.currentScript?.getAttribute('data-key')) {
    init();
  }

  // Export
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Ytng; // CommonJS / Node
  } else if (typeof define === 'function' && define.amd) {
    define([], () => Ytng); // AMD
  } else {
    window.Ytng = Ytng; // Browser global
  }

})(window, document);
