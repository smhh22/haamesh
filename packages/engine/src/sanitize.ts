/**
 * Remove active content from an EPUB document before it enters the reader
 * iframe, and inject a CSP that blocks network access.
 *
 * The iframe sandbox must allow scripts for foliate-js event handling on
 * WebKit, so this sanitizer is the security control. It works on a parsed DOM
 * (not regexes, which are bypassable by reassembly and entity tricks): every
 * dangerous element is removed, event-handler and unsafe URLs are stripped,
 * any author-supplied CSP meta is discarded so it cannot loosen ours, and our
 * restrictive CSP is always injected first in <head>.
 *
 * Document media types must be normalized by the caller; this accepts HTML,
 * XHTML, and SVG markup strings alike (HTML parsing covers SVG subtrees).
 */

const DANGEROUS_ELEMENTS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'form',
  'meta', // re-added below only as our own charset/CSP where needed
];

const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'data',
  'poster',
  'background',
  'cite',
  'longdesc',
]);

/** Attributes that may legitimately point at an inline raster image. */
const IMAGE_URL_ATTRIBUTES = new Set(['src', 'href', 'xlink:href', 'poster', 'background']);

const CSP_META =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src blob: data:; style-src 'unsafe-inline' blob:; font-src 'self' blob: data:; media-src blob: data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';\"/>";

/** C0 controls, space, and DEL: URL parsers strip these around a scheme. */
const stripUrlNoise = (value: string): string => {
  let out = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 0x20 && code !== 0x7f) out += character;
  }
  return out;
};
const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

interface UrlPolicy {
  /** Allow `data:image/{png,jpeg,gif,webp};base64,...` (never SVG/HTML). */
  allowImageData: boolean;
  /** Allow http(s)/protocol-relative URLs (style values, or opt-in link hrefs). */
  allowRemote: boolean;
}

/** Book documents keep external links inert; app surfaces can opt in. */
export interface SanitizeOptions {
  /** Keep http(s) hrefs on anchors (e.g. reader-style Markdown export). */
  allowExternalLinks?: boolean;
}

/**
 * Allowlist URL check. Foliate has already rewritten in-book resources to
 * blob URLs before this runs; relative paths, fragments, and blob URLs stay.
 * Script-capable/unknown schemes and remote URLs are rejected so CSP is a
 * second layer, not the only one.
 */
const isSafeUrl = (value: string, policy: UrlPolicy): boolean => {
  const trimmed = value.trim();
  if (trimmed === '') return true;
  const compact = stripUrlNoise(trimmed);
  if (compact === '') return true;
  if (compact.startsWith('//')) return policy.allowRemote;
  const scheme = SCHEME.exec(compact)?.[1]?.toLowerCase();
  if (!scheme) return true;
  if (scheme === 'blob') return true;
  if (scheme === 'data') return policy.allowImageData && SAFE_IMAGE_DATA_URL.test(compact);
  return (scheme === 'http' || scheme === 'https') && policy.allowRemote;
};

const isSafeStylesheetHref = (value: string): boolean =>
  isSafeUrl(value, { allowImageData: false, allowRemote: false });

/**
 * Validate a srcset candidate list and return a cleaned value, or '' when any
 * candidate is unsafe. Data URLs are rejected here because their commas make
 * candidate splitting ambiguous; foliate rewrites them to blob URLs anyway.
 */
const cleanSrcset = (value: string): string => {
  const kept: string[] = [];
  for (const raw of value.split(',')) {
    const candidate = raw.trim();
    if (!candidate) continue;
    const match = /^(\S+)(?:\s+.+)?$/.exec(candidate);
    if (!match?.[1]) return '';
    const compact = stripUrlNoise(match[1]).toLowerCase();
    if (compact.startsWith('data:')) return '';
    if (!isSafeUrl(match[1], { allowImageData: false, allowRemote: false })) return '';
    kept.push(candidate);
  }
  return kept.join(', ');
};

const hasOnlySafeCssUrls = (value: string): boolean => {
  const pattern = new RegExp(CSS_URL.source, CSS_URL.flags);
  let match: RegExpExecArray | null = pattern.exec(value);
  while (match !== null) {
    if (!isSafeUrl(match[2] ?? '', { allowImageData: true, allowRemote: true })) return false;
    match = pattern.exec(value);
  }
  return true;
};

const sanitizeDocument = (doc: Document, options: SanitizeOptions = {}): Document => {
  for (const tag of DANGEROUS_ELEMENTS) {
    for (const element of Array.from(doc.getElementsByTagName(tag))) {
      element.remove();
    }
  }
  // Namespaced variants (SVG script/meta) are not covered by getElementsByTagName
  // in every engine; a query by local name is.
  for (const element of Array.from(doc.querySelectorAll('script, iframe, object, embed'))) {
    element.remove();
  }
  // Stylesheets stay: EPUB publishers size and align content (formula images,
  // indents) through <link rel="stylesheet"> files, and stripping them breaks
  // layout. foliate rewrites the hrefs to in-book blob URLs, the URL checks
  // below still remove unsafe schemes, and the injected CSP blocks any remote
  // stylesheet (style-src blob: only). Every other link kind still goes.
  for (const element of Array.from(doc.querySelectorAll('link'))) {
    const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    if (
      rel.length !== 1 ||
      rel[0] !== 'stylesheet' ||
      !isSafeStylesheetHref(element.getAttribute('href') ?? '')
    ) {
      element.remove();
    }
  }
  // Malformed markup can produce elements whose names contain '<' (for
  // example <scr<script>), which serialize back into script-looking tags.
  for (const element of Array.from(doc.getElementsByTagName('*'))) {
    if (!/^[a-z][a-z0-9-]*$/i.test(element.localName)) element.remove();
  }

  const all = doc.getElementsByTagName('*');
  for (const element of Array.from(all)) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'ping' || name === 'xml:base') {
        element.removeAttributeNode(attribute);
        continue;
      }
      if (name === 'srcset') {
        const cleaned = cleanSrcset(attribute.value);
        if (cleaned === '') element.removeAttributeNode(attribute);
        else if (cleaned !== attribute.value) element.setAttribute(attribute.name, cleaned);
        continue;
      }
      if (name === 'style') {
        if (!hasOnlySafeCssUrls(attribute.value)) element.removeAttributeNode(attribute);
        continue;
      }
      if (!URL_ATTRIBUTES.has(name)) continue;
      const allowImageData = IMAGE_URL_ATTRIBUTES.has(name);
      const isLinkHref =
        options.allowExternalLinks === true &&
        (name === 'href' || name === 'xlink:href') &&
        (element.localName.toLowerCase() === 'a' || element.localName.toLowerCase() === 'area');
      if (!isSafeUrl(attribute.value, { allowImageData, allowRemote: isLinkHref })) {
        element.removeAttributeNode(attribute);
      }
    }
  }

  // Our CSP goes first in head; any author meta was removed above.
  const head = doc.head ?? doc.createElement('head');
  if (!doc.head) {
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  }
  head.insertAdjacentHTML('afterbegin', CSP_META);
  return doc;
};

/**
 * Sanitize one book document. Returns a full document string suitable for an
 * iframe srcdoc: the restrictive CSP is always present, scripts and handlers
 * are gone, and unsafe URLs are stripped.
 */
export const sanitizeEpubHtml = (html: string, options: SanitizeOptions = {}): string => {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  sanitizeDocument(doc, options);
  // Foliate parses XHTML documents as XML: serialize through XMLSerializer so
  // void elements close and attributes escape; outerHTML would produce
  // HTML-only syntax and a parser error document with no body.
  const serialized = new XMLSerializer().serializeToString(doc.documentElement);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n${serialized}`;
};

/**
 * Spine media types that must pass through the sanitizer. Parameters
 * (charset, profiles) and casing are ignored, and SVG documents are included
 * because they can carry script handlers.
 */
export const isSanitizableMediaType = (type: string | null | undefined): boolean => {
  const normalized = (type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    normalized === 'application/xhtml+xml' ||
    normalized === 'text/html' ||
    normalized === 'image/svg+xml'
  );
};
