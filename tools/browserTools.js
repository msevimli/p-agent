'use strict';
/**
 * tools/browserTools.js — headless-browser tools (browser_goto / browser_read /
 * browser_click / browser_type / browser_close).
 *
 * All execution goes through services/browserManager: ONE shared Chromium
 * instance, one isolated context per chat session, global page cap, idle
 * auto-close, crash relaunch. Results are short, deterministic plain-text
 * objects (or {ok:false, error}) — never stack traces.
 *
 * URL safety: only http:// and https:// are accepted — anything else is
 * rejected before the browser is touched.
 */
const browser = require('../services/browserManager');

const OUTPUT_CAP = 4000; // browser_read visible-text cap (chars), same as the tool-result cap
const TRUNC_MARKER = '[truncated]';

function validateUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, error: 'a URL is required (browser_goto is not a search tool — give the full http(s) address)' };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: `"${s.slice(0, 80)}" is not a valid URL — use the full http(s) address, e.g. https://example.com/page` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `only http:// and https:// URLs are allowed (got "${u.protocol}")` };
  }
  return { ok: true, url: u.href };
}

async function compactText(page) {
  const text = await page.evaluate(() => {
    const pick = (el) => (el ? el.innerText : '');
    let t = pick(document.body);
    if (!t || !t.trim()) t = pick(document.documentElement);
    return t || '';
  });
  // Compact: collapse 3+ blank lines and trailing spaces per line. Keeps
  // paragraphs/list structure without wasting the cap on whitespace.
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// --- tool definitions -------------------------------------------------------

const gotoTool = {
  name: 'browser_goto',
  description:
    'Open a web page in the shared headless browser and return its final URL, HTTP status and page title. ' +
    'Use for pages that render via JavaScript or need a real browser; for plain data endpoints prefer curl. ' +
    'Only http/https URLs are allowed.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full URL to open, e.g. https://example.com' },
    },
    required: ['url'],
  },
  async execute(args) {
    const v = validateUrl(args && args.url);
    if (!v.ok) return v;
    const key = browser.currentSession();
    return browser.withPage(key, async (page) => {
      const started = Date.now();
      let resp;
      try {
        resp = await page.goto(v.url, { waitUntil: 'domcontentloaded' });
      } catch (e) {
        // Navigation itself failed (DNS, refused, timeout) — short, readable.
        const m = browser.friendly(e);
        return {
          ok: false,
          error: `could not open ${v.url}: ${m}. Check the URL and that the site is reachable, then retry`,
        };
      }
      let title = '';
      try { title = (await page.title()) || ''; } catch { /* document never came up */ }
      const status = resp && typeof resp.status === 'function' ? resp.status() : resp && resp.status;
      return {
        ok: true,
        url: page.url(),
        status: status == null ? null : status,
        title,
        ms: Date.now() - started,
      };
    });
  },
};

const readTool = {
  name: 'browser_read',
  description:
    'Read the current page: its visible text (compact, max 4000 chars — longer text is cut with a [truncated] marker), final URL and title. ' +
    'Use after browser_goto or browser_click to see the page content. Never returns raw HTML.',
  parameters: { type: 'object', properties: {} },
  async execute() {
    const key = browser.currentSession();
    return browser.withPage(key, async (page) => {
      const raw = await compactText(page);
      let content = raw;
      let truncated = false;
      if (content.length > OUTPUT_CAP) {
        content = content.slice(0, OUTPUT_CAP - TRUNC_MARKER.length - 1) + '\n' + TRUNC_MARKER;
        truncated = true;
      }
      let title = '';
      try { title = (await page.title()) || ''; } catch { /* ignore */ }
      return {
        ok: true,
        url: page.url(),
        title,
        chars: raw.length,
        truncated,
        content,
      };
    });
  },
};

const TAG_NAMES = new Set(
  ['a', 'abbr', 'article', 'aside', 'b', 'body', 'button', 'caption', 'code', 'div', 'em', 'fieldset',
    'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'html', 'i',
    'img', 'input', 'label', 'legend', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre', 'section', 'select',
    'span', 'strong', 'table', 'tbody', 'td', 'textarea', 'tfoot', 'th', 'thead', 'tr', 'ul']
);
const SELECTOR_PUNCT = /[#.[\]:>~*+=]/;

/** Deterministic target interpretation: CSS selector vs visible text. */
function clickTarget(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { kind: 'none' };
  const looksLikeTag = /^[a-z][a-z0-9-]*$/i.test(s) && TAG_NAMES.has(s.toLowerCase());
  const looksLikeSelector = SELECTOR_PUNCT.test(s) || /[\s]+[a-z-]+$/i.test(s) && s.includes('>');
  return looksLikeTag || looksLikeSelector ? { kind: 'css', value: s } : { kind: 'text', value: s };
}

const clickTool = {
  name: 'browser_click',
  description:
    'Click an element on the current page. The argument is a CSS selector (e.g. "#submit", "button.primary", "a[href*=\"/docs\"]") or the ' +
    'visible text of the element (e.g. "Submit" — plain words are treated as text). Returns a short status.',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector or visible element text' },
    },
    required: ['selector'],
  },
  async execute(args) {
    const target = clickTarget(args && args.selector);
    if (target.kind === 'none') return { ok: false, error: 'a selector or visible text is required (e.g. "#submit" or "Submit")' };
    const key = browser.currentSession();
    return browser.withPage(key, async (page) => {
      const tryClick = async (locator) => {
        await locator.first().click();
        return true;
      };
      const errs = [];
      if (target.kind === 'css') {
        try {
          await tryClick(page.locator(target.value));
          return { ok: true, clicked: target.value, via: 'css', url: page.url() };
        } catch (e) { errs.push(browser.friendly(e)); }
        // Plain-word CSS misses (e.g. a bare word) fall back to text once.
        try {
          await tryClick(page.getByText(target.value, { exact: false }));
          return { ok: true, clicked: target.value, via: 'text', url: page.url() };
        } catch (e) { errs.push(browser.friendly(e)); }
      } else {
        try {
          await tryClick(page.getByText(target.value, { exact: false }));
          return { ok: true, clicked: target.value, via: 'text', url: page.url() };
        } catch (e) { errs.push(browser.friendly(e)); }
      }
      return {
        ok: false,
        error: `no clickable element matched "${target.value.slice(0, 80)}" (tried as ${target.kind}). ` +
          `The page may not have loaded it — browser_read first to see the current content. Last error: ${errs[errs.length - 1]}`,
      };
    }, { retryOnCrash: false }); // never auto-replay an interaction
  },
};

const typeTool = {
  name: 'browser_type',
  description:
    'Type text into a form field (input, textarea or contenteditable) on the current page. `selector` is a CSS selector. ' +
    'With submit:true, presses Enter in the field afterwards (form submit / search).',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector of the field, e.g. "#query" or "input[name=q]"' },
      text: { type: 'string', description: 'Text to type into the field' },
      submit: { type: 'boolean', description: 'Press Enter after typing (default false)' },
    },
    required: ['selector', 'text'],
  },
  async execute(args) {
    const selector = String(args.selector == null ? '' : args.selector).trim();
    const text = String(args.text == null ? '' : args.text);
    if (!selector) return { ok: false, error: 'a field selector is required (e.g. "#query")' };
    if (text === '') return { ok: false, error: 'text to type is required (use browser_click for clicks)' };
    const submit = args.submit === true || args.submit === 'true';
    const key = browser.currentSession();
    return browser.withPage(key, async (page) => {
      try {
        await page.fill(selector, text);
      } catch (e) {
        const m = browser.friendly(e);
        return {
          ok: false,
          error: `could not type into "${selector}": ${m}. It must match an editable field (input/textarea/contenteditable) that is visible on the page`,
        };
      }
      if (submit) {
        try {
          await page.press(selector, 'Enter');
        } catch (e) {
          return { ok: false, error: `typed, but Enter failed: ${browser.friendly(e)}` };
        }
      }
      return { ok: true, field: selector, chars: text.length, submit, url: page.url() };
    }, { retryOnCrash: false }); // an interaction must never replay
  },
};

const closeTool = {
  name: 'browser_close',
  description:
    'Close the current browser session (its context — cookies, cache, open page). Call it when you are done with the page so ' +
    'the limited page slots free up. The shared browser itself stays running for other sessions.',
  parameters: { type: 'object', properties: {} },
  async execute() {
    const key = browser.currentSession();
    const r = await browser.closeContext(key);
    if (!r.ok) return { ok: false, error: 'no active browser session to close (nothing has been opened yet)' };
    return { ok: true, closed: true, note: 'session closed — the next browser call opens a fresh context' };
  },
};

module.exports = { tools: [gotoTool, readTool, clickTool, typeTool, closeTool], OUTPUT_CAP, TRUNC_MARKER, validateUrl, compactText }; // eslint-disable-line max-len