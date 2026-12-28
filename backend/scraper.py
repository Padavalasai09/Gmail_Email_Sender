from __future__ import annotations

import asyncio
import json
import random
import re
from contextlib import suppress
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import quote, urlparse

from playwright.async_api import BrowserContext, Page, Playwright, async_playwright

from models import ContactResult, SessionStatus
from storage import DATA_DIR, utc_now_iso

BASE_DIR = Path(__file__).resolve().parent
SESSION_DIR = BASE_DIR / "linkedin_session"
SESSION_META_PATH = DATA_DIR / "session_meta.json"

LINKEDIN_FEED_URL = "https://www.linkedin.com/feed/"
AUTH_URL_MARKERS = (
    "/login",
    "/uas/login",
    "/checkpoint",
    "/authwall",
    "/challenge",
    "/m/login",
    "linkedin.com/signup",
)

EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
PHONE_RE = re.compile(r"(?:\+?\d|\(\d{2,5}\))[\d\s().-]{5,}\d")


def normalize_linkedin_profile_url(raw_url: str) -> Optional[str]:
    """Normalize any LinkedIn /in/ URL to https://www.linkedin.com/in/<slug>."""
    if not raw_url:
        return None
    candidate = raw_url.strip()
    if candidate.startswith("/in/"):
        candidate = f"https://www.linkedin.com{candidate}"
    elif candidate.startswith("in/"):
        candidate = f"https://www.linkedin.com/{candidate}"

    try:
        parsed = urlparse(candidate)
    except ValueError:
        return None

    host = (parsed.netloc or "").lower()
    if host and "linkedin.com" not in host:
        return None

    match = re.match(r"^/in/([^/?#]+)", parsed.path or "")
    if not match:
        return None

    slug = match.group(1).strip().strip("/")
    if not slug or slug.lower() in {"unavailable", "me", "add", "edit"}:
        return None

    return f"https://www.linkedin.com/in/{slug}"


def _clean_email(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    cleaned = value.strip()
    if cleaned.lower().startswith("mailto:"):
        cleaned = cleaned[7:]
    cleaned = cleaned.split("?")[0].strip()
    match = EMAIL_RE.search(cleaned)
    if not match:
        return None
    email = match.group(0).strip()
    if email.lower().endswith("@linkedin.com"):
        return None
    return email


def _clean_phone_list(values: list[str]) -> Optional[str]:
    cleaned_numbers: list[str] = []
    seen: set[str] = set()
    for raw in values:
        if not raw:
            continue
        # Strip labels like "(Mobile)", "(Work)", "(Home)", "(Other)".
        stripped = re.sub(r"\((?:mobile|work|home|other|cell|office|direct)\)", "", raw, flags=re.IGNORECASE).strip()
        for match in PHONE_RE.findall(stripped):
            num = re.sub(r"\s+", " ", match).strip(" .,-")
            if num.startswith("(") and ")" not in num:
                num = num.lstrip("(")
            elif num.endswith(")") and "(" not in num:
                num = num.rstrip(")")
            digits = re.sub(r"\D", "", num)
            if 7 <= len(digits) <= 15 and digits not in seen:
                # Re-attach leading + if it was stripped during trimming.
                idx = match.find("+")
                if idx != -1 and not num.startswith("+"):
                    num = f"+{num}"
                seen.add(digits)
                cleaned_numbers.append(num)
    return ", ".join(cleaned_numbers) if cleaned_numbers else None


def _clean_external_url(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if "linkedin.com" in cleaned.lower():
        return None
    return cleaned


EXTRACT_CARDS_JS = r"""
() => {
  const cleanText = (s) => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();

  const extractSlug = (href) => {
    if (!href) return null;
    try {
      const u = new URL(href, 'https://www.linkedin.com');
      if (!u.hostname.includes('linkedin.com')) return null;
      const p = u.pathname || '';
      if (p.includes('/overlay/') || p.includes('/details/') || p.includes('/recent-activity/')) return null;
      const m = p.match(/^\/in\/([^/?#]+)/);
      if (!m) return null;
      const slug = m[1].trim();
      if (!slug || ['unavailable', 'me', 'add', 'edit'].includes(slug.toLowerCase())) return null;
      return slug;
    } catch {
      return null;
    }
  };

  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return true;
  };

  const stripNameNoise = (raw) => {
    let s = cleanText(raw);
    s = s.replace(/^View\s+/i, '').replace(/[’']s\s+profile$/i, '').replace(/\s+profile$/i, '');
    s = s.replace(/\s*[•·]\s*(?:1st|2nd|3rd\+?|3rd).*$/i, '');
    s = s.replace(/\s*,?\s*Verified.*$/i, '');
    s = s.replace(/\s*Status is\s+(?:online|reachable|offline).*$/i, '');
    s = s.replace(/\s*\([^)]*pronouns?[^)]*\)\s*/gi, ' ');
    return cleanText(s);
  };

  const isIgnoredLine = (line, nameLower) => {
    const low = line.toLowerCase();
    if (!line || line.length < 2) return true;
    if (nameLower && (low === nameLower || low.startsWith(nameLower + ' •') || low.startsWith(nameLower + ' ·') || low.startsWith(nameLower + ',') || stripNameNoise(line).toLowerCase() === nameLower)) return true;
    if (/^[•·\s]*(1st|2nd|3rd\+?|3rd)(\s*degree connection)?$/i.test(line)) return true;
    if (/^(view\s+.+profile|linkedin member|verified|status is .+|open to work|hiring|premium|top voice)$/i.test(line)) return true;
    if (/^(connect|follow|following|message|pending|more|save|send|invite|view full profile)$/i.test(line)) return true;
    if (/^(current|past|education|summary|skills|services|provides services|talks about|languages|publications)\s*:/i.test(line)) return true;
    if (/mutual connection|followers?$|\bconnections?$/i.test(low) && /\d|mutual/.test(low)) return true;
    if (/^is a mutual connection|^are mutual connections|^followed by|^shared group/i.test(low)) return true;
    if (/^active\s+\d|^posted\s+\d/i.test(low)) return true;
    if (/^[•·|,.\-–—]+$/.test(line)) return true;
    return false;
  };

  const collectTextLines = (card) => {
    const lines = [];
    const seen = new Set();
    const candidates = card.querySelectorAll('p, div, span, li');
    for (const el of candidates) {
      if (el.closest('button, nav, svg, .visually-hidden, .sr-only')) continue;
      if (el.getAttribute('aria-hidden') === 'true' && !el.closest('a[href*="/in/"]')) continue;
      if (!isVisible(el)) continue;
      // Prefer leaf-ish text containers so we don't concatenate whole cards.
      const hasBlockChild = Array.from(el.children).some((c) => {
        const tag = c.tagName;
        return tag === 'DIV' || tag === 'P' || tag === 'UL' || tag === 'OL' || tag === 'LI' || tag === 'SECTION';
      });
      if (hasBlockChild) continue;
      if (el.querySelectorAll('a[href*="/in/"]').length > 1) continue;

      const text = cleanText(el.innerText || el.textContent || '');
      if (!text || text.length > 260) continue;
      // Skip exact duplicate parent/child repeats already captured.
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(text);
    }
    return lines;
  };

  const cardSelectors = [
    'div[data-view-name="search-entity-result-universal-template"]',
    'li.reusable-search__result-container',
    'div[data-chameleon-result-urn]',
    'div.entity-result',
    'div[role="listitem"]',
    'ul[role="list"] > li',
  ];

  let cards = [];
  for (const sel of cardSelectors) {
    const found = Array.from(document.querySelectorAll(sel)).filter((el) => {
      if (el.closest('header, nav, footer, aside')) return false;
      const links = Array.from(el.querySelectorAll('a[href*="/in/"]')).filter((a) => extractSlug(a.getAttribute('href')));
      if (links.length === 0) return false;
      const uniqueSlugs = new Set(links.map((a) => extractSlug(a.getAttribute('href'))));
      return uniqueSlugs.size === 1;
    });
    if (found.length >= 1) {
      cards = found;
      break;
    }
  }

  // Fallback: group individual /in/ links inside main by smallest unique ancestor card.
  if (cards.length === 0) {
    const root = document.querySelector('main') || document.body;
    const links = Array.from(root.querySelectorAll('a[href*="/in/"]')).filter((a) => {
      if (a.closest('header, nav, footer, aside')) return false;
      return Boolean(extractSlug(a.getAttribute('href')));
    });
    const seenSlugs = new Set();
    for (const link of links) {
      const slug = extractSlug(link.getAttribute('href'));
      if (!slug || seenSlugs.has(slug)) continue;
      let container = link;
      let depth = 0;
      while (container.parentElement && depth < 8) {
        const parent = container.parentElement;
        if (['MAIN', 'BODY', 'HTML', 'UL', 'OL'].includes(parent.tagName)) break;
        const slugsInParent = new Set(
          Array.from(parent.querySelectorAll('a[href*="/in/"]'))
            .map((a) => extractSlug(a.getAttribute('href')))
            .filter(Boolean)
        );
        if (slugsInParent.size > 1) break;
        container = parent;
        depth += 1;
      }
      seenSlugs.add(slug);
      cards.push(container);
    }
  }

  const results = [];
  const emittedSlugs = new Set();

  for (const card of cards) {
    const allProfileLinks = Array.from(card.querySelectorAll('a[href*="/in/"]')).filter((a) => extractSlug(a.getAttribute('href')));
    if (allProfileLinks.length === 0) continue;

    const slug = extractSlug(allProfileLinks[0].getAttribute('href'));
    if (!slug || emittedSlugs.has(slug)) continue;

    // Pick the link most likely to hold the person's name rather than the avatar image.
    const namedLink = allProfileLinks.find((a) => a.querySelector('span[aria-hidden="true"]') && cleanText(a.querySelector('span[aria-hidden="true"]').textContent))
      || allProfileLinks.find((a) => {
        const t = stripNameNoise(a.innerText || a.textContent || '');
        return t.length >= 2 && !/^\s*$/.test(t);
      })
      || allProfileLinks[0];

    let name = '';
    const ariaSpan = namedLink.querySelector('span[aria-hidden="true"]');
    if (ariaSpan && cleanText(ariaSpan.textContent)) {
      name = stripNameNoise(ariaSpan.textContent);
    }
    if (!name) {
      name = stripNameNoise(namedLink.innerText || namedLink.textContent || '');
    }
    if (!name) {
      const img = card.querySelector('img[alt]');
      const alt = cleanText(img ? img.getAttribute('alt') : '');
      if (alt && !/linkedin|logo|default|ghost/i.test(alt)) {
        name = stripNameNoise(alt);
      }
    }
    if (!name || /linkedin member/i.test(name)) {
      continue;
    }

    // Headline and location via classic selectors first.
    let headline = '';
    let location = '';
    const headlineEl = card.querySelector(
      '.entity-result__primary-subtitle, .reusable-search-simple-insight__text, [data-anonymize="headline"]'
    );
    const locationEl = card.querySelector(
      '.entity-result__secondary-subtitle, [data-anonymize="location"]'
    );

    if (headlineEl && !headlineEl.classList.contains('reusable-search-simple-insight__text')) {
      headline = cleanText(headlineEl.innerText || headlineEl.textContent || '');
    }
    if (locationEl) {
      location = cleanText(locationEl.innerText || locationEl.textContent || '');
    }

    // Fallback: parse clean text lines inside the card (for newer SDUI / obfuscated DOM).
    if (!headline || !location) {
      const nameLower = name.toLowerCase();
      const rawLines = collectTextLines(card).filter((line) => !isIgnoredLine(line, nameLower));
      // Filter out lines embedded inside headline or location already found.
      const filtered = [];
      for (const line of rawLines) {
        const low = line.toLowerCase();
        if (nameLower.includes(low) && low.length < 4) continue;
        if (headline && low === headline.toLowerCase()) continue;
        if (location && low === location.toLowerCase()) continue;
        // Skip mutual connection / avatar alt fragments.
        if (/^(.+)\s+is\s+(?:in\s+your|a\s+mutual)/i.test(line)) continue;
        // Skip partial inline name matches such as "• 2nd" or " · 3rd+".
        if (/^[•·]\s*\d/.test(line)) continue;
        // Avoid duplicating a shorter span already contained in the previous line (or vice versa).
        const dup = filtered.some((prev) => prev.toLowerCase() === low || (prev.length > low.length && prev.toLowerCase().includes(low) && prev.length - low.length < 25));
        if (dup) continue;
        filtered.push(line);
      }
      if (!headline && filtered.length >= 1) {
        headline = filtered.shift() || '';
      }
      if (!location && filtered.length >= 1) {
        // Pick the first remaining short line that looks like a location (not a long bio paragraph).
        const locIdx = filtered.findIndex((l) => l.length <= 90 && !l.endsWith('...') && !/^summary\b/i.test(l));
        if (locIdx !== -1) {
          location = filtered[locIdx];
        }
      }
    }

    emittedSlugs.add(slug);
    results.push({
      name,
      headline,
      location,
      linkedin_url: `https://www.linkedin.com/in/${slug}`,
    });
  }

  const bodyText = cleanText((document.querySelector('main') || document.body).innerText || '');
  const noResults =
    Boolean(document.querySelector('.search-reusable-search-no-results')) ||
    /no results found/i.test(bodyText) && results.length === 0;

  return { cards: results, noResults };
}
"""


EXTRACT_CONTACT_INFO_JS = r"""
() => {
  const cleanText = (s) => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

  // Traverse document plus any open Shadow DOM roots (e.g., LinkedIn #interop-outlet).
  const collectRoots = () => {
    const roots = [document];
    const visited = new Set([document]);
    for (let i = 0; i < roots.length && roots.length < 40; i++) {
      const root = roots[i];
      let nodes = [];
      try {
        nodes = root.querySelectorAll('*');
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (el.shadowRoot && !visited.has(el.shadowRoot)) {
          visited.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
      }
    }
    return roots;
  };

  const roots = collectRoots();

  const queryAll = (selector) => {
    const out = [];
    for (const root of roots) {
      try {
        out.push(...root.querySelectorAll(selector));
      } catch {
        // ignore invalid selector in specific root
      }
    }
    return out;
  };

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      // In jsdom/headless setContent without layout height can be 0 only for unattached; skip strictly hidden.
      if (rect && rect.width === 0 && rect.height === 0 && el.offsetParent === null && el.tagName !== 'DIALOG') {
        return false;
      }
    } catch {
      return true;
    }
    return true;
  };

  const pickFallback = (sel) => {
    const el = queryAll(sel).find((n) => cleanText(n.innerText || n.textContent));
    return el ? cleanText(el.innerText || el.textContent) : '';
  };

  const fallbackName = pickFallback('dialog h1, [role="dialog"] h1, main h1, .text-heading-xlarge');
  const fallbackHeadline = pickFallback('.text-body-medium.break-words, main section .text-body-medium');
  const fallbackLocation = pickFallback('.pv-text-details__left-panel span.text-body-small.inline, main section span.text-body-small.inline');

  // Collect all modal/dialog candidates across document + shadow roots and score them.
  const modalSelectors = [
    'dialog[open]',
    'dialog',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    '.artdeco-modal__content',
    '.artdeco-modal',
    '[data-test-modal]',
    '[data-test-modal-container]',
    '[data-testid*="modal" i]',
    '[data-testid*="dialog" i]',
    '.pv-contact-info',
    'section.pv-contact-info',
    '#artdeco-modal-outlet > *',
  ];

  const candidateSet = new Set();
  for (const sel of modalSelectors) {
    for (const el of queryAll(sel)) {
      candidateSet.add(el);
    }
  }

  const scoreContainer = (el) => {
    if (!isVisible(el)) return -1;
    const text = cleanText(el.innerText || el.textContent);
    if (text.length < 10) return -1;
    const low = text.toLowerCase();
    let score = 0;
    const hasMailto = Boolean(el.querySelector('a[href^="mailto:" i]'));
    const hasTel = Boolean(el.querySelector('a[href^="tel:" i]'));
    const hasContactHeading = /\bcontact\s+info\b/.test(low);
    const hasProfileLink = Boolean(el.querySelector('a[href*="linkedin.com/in/" i], a[href^="/in/" i]'));
    if (hasMailto) score += 120;
    if (hasContactHeading) score += 80;
    if (hasProfileLink && (hasContactHeading || /\bprofile\b/.test(low))) score += 50;
    if (hasTel) score += 40;
    if (/\bemail\b/.test(low)) score += 25;
    if (/\bphone\b/.test(low)) score += 25;
    if (/\bwebsite/.test(low)) score += 15;
    if (/\btwitter\b|\bx\s*\(twitter\)/.test(low)) score += 10;
    // Penalize unrelated messaging / cookie / promo dialogs.
    if (/\bmessaging\b/.test(low) && !hasContactHeading && !hasMailto) score -= 60;
    if (/\bcookie\b|\bconsent\b/.test(low) && !hasContactHeading) score -= 60;
    return score;
  };

  let modal = null;
  let bestScore = -1;
  let bestLen = Infinity;
  let visibleDialogs = 0;

  for (const el of candidateSet) {
    if (isVisible(el)) visibleDialogs += 1;
    const score = scoreContainer(el);
    if (score <= 0) continue;
    const textLen = cleanText(el.innerText || el.textContent).length;
    if (score > bestScore || (score === bestScore && textLen < bestLen)) {
      bestScore = score;
      bestLen = textLen;
      modal = el;
    }
  }

  // Heading-based fallback when LinkedIn renders Contact info without role="dialog" / <dialog>.
  if (!modal || bestScore < 40) {
    const headings = queryAll('h1, h2, h3, h4, span, p, div').filter((el) => {
      if (el.children.length > 2) return false;
      // Never match the profile header's "Contact info" trigger link or button!
      if (el.closest('a, button, [role="button"]')) return false;
      const t = cleanText(el.innerText || el.textContent);
      return /^contact\s+info$/i.test(t) && isVisible(el);
    });
    for (const h of headings) {
      let cur = h.parentElement;
      for (let step = 0; step < 6 && cur; step++) {
        if (['BODY', 'HTML', 'MAIN'].includes(cur.tagName)) break;
        const text = cleanText(cur.innerText || cur.textContent);
        const low = text.toLowerCase();
        // Exclude the profile top-card wrapper (contains Connect/Message/Follow/followers).
        const looksLikeProfileHeader =
          /\b(followers?|connections?)\b/.test(low) && !cur.querySelector('a[href^="mailto:" i]');
        if (looksLikeProfileHeader) break;
        const looksLikeContactCard =
          cur.querySelector('a[href^="mailto:" i], a[href^="tel:" i]') ||
          (/\bprofile\b/.test(low) && cur.querySelector('a[href*="linkedin.com/in/" i], a[href^="/in/" i]')) ||
          (/\b(email|phone|website)\b/.test(low) && /\bprofile\b/.test(low));
        if (looksLikeContactCard && text.length > 20 && text.length < 2500) {
          modal = cur;
          bestScore = Math.max(bestScore, 90);
          break;
        }
        cur = cur.parentElement;
      }
      if (modal && bestScore >= 90) break;
    }
  }

  const allMailtoLinks = queryAll('a[href^="mailto:" i]');
  const onOverlayUrl = /\/overlay\/contact-info/i.test(window.location.href || '');
  const debugInfo = {
    url: window.location.href || '',
    visibleDialogs,
    mailtoCount: allMailtoLinks.length,
    shadowRoots: roots.length - 1,
    score: bestScore,
    pickedTag: modal ? `${modal.tagName.toLowerCase()}${modal.getAttribute('role') ? `[role=${modal.getAttribute('role')}]` : ''}` : null,
    preview: modal ? cleanText(modal.innerText || modal.textContent).slice(0, 180) : '',
  };

  if (!modal && !(onOverlayUrl && allMailtoLinks.length > 0)) {
    return {
      modalFound: false,
      email: null,
      phones: [],
      website: null,
      twitter: null,
      fallbackName,
      fallbackHeadline,
      fallbackLocation,
      debugInfo,
    };
  }

  const searchRoot = modal || document;

  const findSectionByLabel = (labelRegex) => {
    // 1. Prefer classic pv-contact-info section blocks.
    const classicSections = Array.from(searchRoot.querySelectorAll('section.pv-contact-info__contact-type, section'));
    for (const sec of classicSections) {
      const heading = sec.querySelector('h1, h2, h3, h4, h5, dt, .pv-contact-info__header');
      if (heading && labelRegex.test(cleanText(heading.textContent))) {
        return sec;
      }
    }
    // 2. SDUI fallback: heading element matching label, checking next sibling or closest small parent wrapper.
    const headings = Array.from(searchRoot.querySelectorAll('h1, h2, h3, h4, h5, dt, span, p, div')).filter((el) => {
      if (el.children.length > 1) return false;
      const t = cleanText(el.innerText || el.textContent);
      return t.length <= 32 && labelRegex.test(t);
    });
    for (const h of headings) {
      const next = h.nextElementSibling;
      if (next && cleanText(next.innerText || next.textContent).length > 1) {
        // Prefer parent if it only wraps this heading + its value (no unrelated section headings).
        const parent = h.parentElement;
        if (parent && parent !== searchRoot) {
          const pText = cleanText(parent.innerText || parent.textContent);
          if (pText.length < 400 && parent.querySelectorAll('h2, h3, h4, section.pv-contact-info__contact-type').length <= 1) {
            return parent;
          }
        }
        return next;
      }
      let cur = h.parentElement;
      for (let steps = 0; cur && cur !== searchRoot && steps < 4; steps++) {
        const text = cleanText(cur.innerText || cur.textContent);
        const headingCount = cur.querySelectorAll('h2, h3, h4, section.pv-contact-info__contact-type').length;
        if (headingCount <= 1 && text.length > cleanText(h.textContent).length + 2 && text.length < 500) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }
    return null;
  };

  const isLinkedInEmail = (raw) => /@linkedin\.com\b/i.test(raw || '');

  // --- Email ---
  let email = null;
  const scopedMailtos = Array.from(searchRoot.querySelectorAll('a[href^="mailto:" i]'));
  const candidateMailtos = scopedMailtos.length > 0 ? scopedMailtos : (onOverlayUrl ? allMailtoLinks : []);
  for (const link of candidateMailtos) {
    const hrefVal = link.getAttribute('href') || '';
    const txtVal = link.textContent || '';
    const val = hrefVal.replace(/^mailto:/i, '').split('?')[0].trim() || txtVal.trim();
    if (EMAIL_REGEX.test(val) && !isLinkedInEmail(val)) {
      email = hrefVal || txtVal;
      break;
    }
  }
  if (!email) {
    const emailSec = findSectionByLabel(/^e-?mail(?:\s+address)?$/i);
    if (emailSec) {
      const m = (emailSec.innerText || emailSec.textContent || '').match(EMAIL_REGEX);
      if (m && !isLinkedInEmail(m[0])) email = m[0];
    }
  }
  // Final fallback strictly inside the confirmed Contact Info modal container.
  if (!email && modal && bestScore >= 40) {
    const modalText = cleanText(modal.innerText || modal.textContent);
    const matches = modalText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
    const found = matches.find((m) => !isLinkedInEmail(m));
    if (found) email = found;
  }

  // --- Phone ---
  const phones = [];
  for (const telLink of searchRoot.querySelectorAll('a[href^="tel:" i]')) {
    phones.push((telLink.getAttribute('href') || '').replace(/^tel:/i, '').trim());
    const t = cleanText(telLink.innerText || telLink.textContent);
    if (t) phones.push(t);
  }
  const phoneSec = findSectionByLabel(/^phone(?:\s+numbers?)?$/i);
  if (phoneSec) {
    const items = Array.from(phoneSec.querySelectorAll('ul li, span, a[href^="tel:" i], p, div'));
    if (items.length > 0) {
      for (const el of items) {
        if (el.matches('h1, h2, h3, h4, h5, dt')) continue;
        if (el.children.length > 0 && el.tagName !== 'LI') continue;
        const txt = cleanText(el.innerText || el.textContent);
        if (!txt || /^phone(?:\s+numbers?)?$/i.test(txt)) continue;
        phones.push(txt);
      }
    } else {
      phones.push(cleanText(phoneSec.innerText || phoneSec.textContent));
    }
  }

  // --- Website ---
  let website = null;
  const webSec = findSectionByLabel(/^websites?$/i);
  if (webSec) {
    const webLinks = Array.from(webSec.querySelectorAll('a[href^="http"]'))
      .map((a) => cleanText(a.getAttribute('href')))
      .filter((u) => u && !u.toLowerCase().includes('linkedin.com'));
    if (webLinks.length > 0) {
      website = webLinks.join(', ');
    }
  }

  // --- Twitter / X ---
  let twitter = null;
  const twitterSec = findSectionByLabel(/^(?:twitter|x|x\s*\(twitter\))$/i);
  if (twitterSec) {
    const twLink = Array.from(twitterSec.querySelectorAll('a[href]')).find((a) => {
      const href = (a.getAttribute('href') || '').toLowerCase();
      return href && !href.includes('linkedin.com');
    });
    if (twLink) {
      twitter = cleanText(twLink.getAttribute('href') || twLink.textContent);
    } else {
      const txt = cleanText(twitterSec.innerText || twitterSec.textContent)
        .replace(/^(?:twitter|x|x\s*\(twitter\))\s*/i, '')
        .trim();
      if (txt) twitter = txt;
    }
  }

  return {
    modalFound: true,
    email,
    phones,
    website,
    twitter,
    fallbackName,
    fallbackHeadline,
    fallbackLocation,
    debugInfo,
  };
}
"""


class BrowserManager:
    """Manages a single Playwright persistent Chromium context shared across login and scrape jobs."""

    def __init__(self, session_dir: Path = SESSION_DIR) -> None:
        self.session_dir = session_dir
        self._lock = asyncio.Lock()
        self._playwright: Optional[Playwright] = None
        self._context: Optional[BrowserContext] = None
        self._watcher_task: Optional[asyncio.Task[None]] = None
        self._meta = self._load_meta()

    def _load_meta(self) -> dict[str, Any]:
        if SESSION_META_PATH.exists():
            try:
                return json.loads(SESSION_META_PATH.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return {}
        return {}

    def _save_meta(self, logged_in: bool, message: str) -> None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        self._meta = {
            "logged_in": logged_in,
            "last_checked": utc_now_iso(),
            "message": message,
        }
        with suppress(OSError):
            SESSION_META_PATH.write_text(json.dumps(self._meta, indent=2), encoding="utf-8")

    def _session_has_profile_files(self) -> bool:
        if not self.session_dir.exists():
            return False
        cookie_candidates = [
            self.session_dir / "Default" / "Network" / "Cookies",
            self.session_dir / "Default" / "Cookies",
        ]
        if any(p.exists() and p.stat().st_size > 0 for p in cookie_candidates):
            return True
        return any(self.session_dir.iterdir())

    def is_open(self) -> bool:
        if self._context is None:
            return False
        try:
            _ = self._context.pages
            return True
        except Exception:
            self._context = None
            return False

    def _on_context_close(self) -> None:
        self._context = None

    async def ensure_context(self) -> BrowserContext:
        async with self._lock:
            if self._context is not None:
                try:
                    _ = self._context.pages
                    return self._context
                except Exception:
                    self._context = None

            self.session_dir.mkdir(parents=True, exist_ok=True)
            if self._playwright is None:
                self._playwright = await async_playwright().start()

            context = await self._playwright.chromium.launch_persistent_context(
                user_data_dir=str(self.session_dir),
                headless=False,
                viewport={"width": 1280, "height": 860},
                args=["--disable-dev-shm-usage"],
            )
            context.on("close", self._on_context_close)
            self._context = context
            self._start_watcher()
            return context

    async def get_primary_page(self) -> Page:
        context = await self.ensure_context()
        open_pages = [p for p in context.pages if not p.is_closed()]
        if open_pages:
            return open_pages[0]
        return await context.new_page()

    def _start_watcher(self) -> None:
        if self._watcher_task and not self._watcher_task.done():
            return
        self._watcher_task = asyncio.create_task(self._watch_auth_cookies())

    async def _watch_auth_cookies(self) -> None:
        try:
            while self.is_open():
                await self.refresh_live_auth_state()
                await asyncio.sleep(2.5)
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def refresh_live_auth_state(self) -> Optional[bool]:
        """Inspect live LinkedIn cookies if Chromium is currently open."""
        if not self.is_open() or self._context is None:
            return None
        try:
            cookies = await self._context.cookies(["https://www.linkedin.com"])
            has_li_at = any(c.get("name") == "li_at" and bool(c.get("value")) for c in cookies)
            if has_li_at:
                self._save_meta(True, "LinkedIn session cookie detected.")
            else:
                self._save_meta(False, "Browser is open, waiting for LinkedIn login.")
            return has_li_at
        except Exception:
            return None

    async def get_status(self) -> SessionStatus:
        session_exists = self._session_has_profile_files()
        browser_open = self.is_open()

        if browser_open:
            live_auth = await self.refresh_live_auth_state()
            if live_auth is True:
                return SessionStatus(
                    session_exists=True,
                    logged_in=True,
                    status="connected",
                    session_dir=str(self.session_dir),
                    browser_open=True,
                    last_checked=self._meta.get("last_checked"),
                    message="Connected to LinkedIn via active browser session.",
                )
            return SessionStatus(
                session_exists=session_exists,
                logged_in=False,
                status="not_logged_in",
                session_dir=str(self.session_dir),
                browser_open=True,
                last_checked=self._meta.get("last_checked"),
                message="Browser window is open — please complete LinkedIn login.",
            )

        if not session_exists:
            return SessionStatus(
                session_exists=False,
                logged_in=False,
                status="not_logged_in",
                session_dir=str(self.session_dir),
                browser_open=False,
                last_checked=self._meta.get("last_checked"),
                message="No saved LinkedIn session found. Click 'Open LinkedIn Login' to sign in once.",
            )

        last_logged_in = self._meta.get("logged_in")
        if last_logged_in is True:
            return SessionStatus(
                session_exists=True,
                logged_in=True,
                status="connected",
                session_dir=str(self.session_dir),
                browser_open=False,
                last_checked=self._meta.get("last_checked"),
                message="Saved LinkedIn session found (ready to run).",
            )
        if last_logged_in is False:
            return SessionStatus(
                session_exists=True,
                logged_in=False,
                status="not_logged_in",
                session_dir=str(self.session_dir),
                browser_open=False,
                last_checked=self._meta.get("last_checked"),
                message="Session folder exists, but login was not verified yet.",
            )
        return SessionStatus(
            session_exists=True,
            logged_in=False,
            status="unknown",
            session_dir=str(self.session_dir),
            browser_open=False,
            last_checked=self._meta.get("last_checked"),
            message="Saved browser profile found. Verify login by opening LinkedIn.",
        )

    async def open_login_window(self) -> SessionStatus:
        page = await self.get_primary_page()
        with suppress(Exception):
            await page.bring_to_front()
        current_url = page.url or ""
        if "linkedin.com" not in current_url.lower() or "about:blank" in current_url.lower():
            with suppress(Exception):
                await page.goto(LINKEDIN_FEED_URL, wait_until="domcontentloaded", timeout=30000)
        return await self.get_status()

    def mark_auth_state(self, logged_in: bool, message: str) -> None:
        self._save_meta(logged_in, message)

    async def shutdown(self) -> None:
        if self._watcher_task:
            self._watcher_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._watcher_task
            self._watcher_task = None
        async with self._lock:
            if self._context is not None:
                with suppress(Exception):
                    await self._context.close()
                self._context = None
            if self._playwright is not None:
                with suppress(Exception):
                    await self._playwright.stop()
                self._playwright = None


async def is_auth_wall(page: Page) -> bool:
    """Detect LinkedIn login, authwall, checkpoint, or verification screens."""
    url = (page.url or "").lower()
    if any(marker in url for marker in AUTH_URL_MARKERS):
        return True
    try:
        has_login_form = await page.evaluate(
            """() => {
                if (document.querySelector('input[name="session_key"]')) return true;
                if (document.querySelector('input#username') && document.querySelector('input#password')) return true;
                if (document.querySelector('form.login__form, .authwall-join-form')) return true;
                return false;
            }"""
        )
        return bool(has_login_form)
    except Exception:
        return False


async def _sleep_interruptible(seconds: float, stop_event: asyncio.Event) -> bool:
    """Sleep for `seconds` unless `stop_event` is set. Returns True if interrupted."""
    if seconds <= 0:
        return stop_event.is_set()
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=seconds)
        return True
    except asyncio.TimeoutError:
        return False


async def run_linkedin_scrape(
    *,
    browser_manager: BrowserManager,
    query: str,
    max_profiles: int,
    min_delay: float,
    max_delay: float,
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: Callable[[str, str], Awaitable[None]],
    on_progress: Callable[[int, int, int, int, str], Awaitable[None]],
    on_result: Callable[[ContactResult], Awaitable[None]],
    on_login_required: Callable[[str], Awaitable[None]],
) -> dict[str, Any]:
    """
    Execute a full LinkedIn People search + Contact Info extraction run.

    Callbacks:
    - on_log(level, message)
    - on_progress(checked_count, found_count, total_collected, max_profiles, phase)
    - on_result(contact)
    - on_login_required(reason)
    """
    checked_count = 0
    found_count = 0
    collected_profiles: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    async def wait_for_manual_login(page_ref: Page, target_url: str, reason: str) -> Optional[Page]:
        browser_manager.mark_auth_state(False, reason)
        resume_event.clear()
        await on_login_required(reason)
        await on_log("auth", f"Paused: {reason} Complete login in the browser window, then click 'I've Logged In — Resume'.")
        with suppress(Exception):
            await page_ref.bring_to_front()

        # Wait until user clicks Resume OR clicks Stop.
        while not resume_event.is_set() and not stop_event.is_set():
            await asyncio.sleep(0.35)

        if stop_event.is_set():
            return None

        resume_event.clear()
        await on_log("info", "Resuming job — checking LinkedIn session...")
        new_page = await browser_manager.get_primary_page()
        with suppress(Exception):
            await new_page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
        await asyncio.sleep(1.5)
        return new_page

    async def safe_navigate(page_ref: Page, url: str, timeout_ms: int = 30000) -> tuple[Optional[Page], bool]:
        """Navigate and pause automatically if LinkedIn shows an auth/checkpoint wall."""
        cur_page = page_ref
        for attempt in range(4):
            if stop_event.is_set():
                return cur_page, False
            try:
                await cur_page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            except Exception as exc:
                err_text = str(exc)
                if "Target page, context or browser has been closed" in err_text or cur_page.is_closed():
                    await on_log("warn", "Browser tab was closed — reopening persistent LinkedIn window...")
                    cur_page = await browser_manager.get_primary_page()
                    await cur_page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                else:
                    raise

            await asyncio.sleep(1.2)
            if not await is_auth_wall(cur_page):
                live_auth = await browser_manager.refresh_live_auth_state()
                if live_auth is True:
                    browser_manager.mark_auth_state(True, "Authenticated LinkedIn session verified.")
                return cur_page, True

            reason = (
                "LinkedIn verification/checkpoint detected."
                if "/checkpoint" in (cur_page.url or "").lower() or "/challenge" in (cur_page.url or "").lower()
                else "LinkedIn login required."
            )
            if attempt == 3:
                await on_log("error", "Auth wall persisted after multiple resume attempts. Stopping job safely.")
                return cur_page, False
            resumed_page = await wait_for_manual_login(cur_page, url, reason)
            if resumed_page is None:
                return cur_page, False
            cur_page = resumed_page
        return cur_page, False

    await on_log("info", f"Opening persistent LinkedIn browser session for query: \"{query}\"")
    page = await browser_manager.get_primary_page()

    # Phase 1: Search People & collect deduplicated profile cards across pages.
    encoded_query = quote(query)
    page_num = 1
    max_pages = 100
    consecutive_empty_pages = 0

    while len(collected_profiles) < max_profiles and page_num <= max_pages:
        if stop_event.is_set():
            break

        search_url = f"https://www.linkedin.com/search/results/people/?keywords={encoded_query}&page={page_num}"
        await on_log("info", f"Searching page {page_num}...")
        await on_progress(checked_count, found_count, len(collected_profiles), max_profiles, "searching")

        try:
            page, ok = await safe_navigate(page, search_url, timeout_ms=30000)
        except Exception as exc:
            await on_log("error", f"Failed loading search page {page_num}: {exc}")
            break

        if stop_event.is_set() or not ok:
            break

        # Wait briefly for LinkedIn search cards to render.
        card_wait_selectors = (
            'a[href*="/in/"], '
            'div[data-view-name="search-entity-result-universal-template"], '
            'li.reusable-search__result-container, '
            '[data-chameleon-result-urn], '
            '.search-reusable-search-no-results'
        )
        with suppress(Exception):
            await page.wait_for_selector(card_wait_selectors, timeout=10000)

        # Scroll down smoothly to hydrate lazy-loaded cards.
        for fraction in (0.35, 0.7, 1.0):
            if stop_event.is_set():
                break
            with suppress(Exception):
                await page.evaluate(f"window.scrollTo(0, document.body.scrollHeight * {fraction});")
            await asyncio.sleep(0.55)
        with suppress(Exception):
            await page.evaluate("window.scrollTo(0, 0);")
        await asyncio.sleep(0.4)

        try:
            extracted = await page.evaluate(EXTRACT_CARDS_JS)
        except Exception as exc:
            await on_log("warn", f"Error parsing cards on page {page_num}: {exc}")
            extracted = {"cards": [], "noResults": False}

        cards = extracted.get("cards", []) or []
        no_results = bool(extracted.get("noResults", False))

        new_on_page = 0
        for card in cards:
            if len(collected_profiles) >= max_profiles:
                break
            clean_url = normalize_linkedin_profile_url(card.get("linkedin_url", ""))
            if not clean_url or clean_url in seen_urls:
                continue
            seen_urls.add(clean_url)
            collected_profiles.append(
                {
                    "name": (card.get("name") or "Unknown Profile").strip(),
                    "headline": (card.get("headline") or "").strip(),
                    "location": (card.get("location") or "").strip(),
                    "linkedin_url": clean_url,
                }
            )
            new_on_page += 1

        await on_log(
            "info",
            f"Page {page_num}: found {len(cards)} card(s), added {new_on_page} new profile(s) ({len(collected_profiles)}/{max_profiles} collected).",
        )
        await on_progress(checked_count, found_count, len(collected_profiles), max_profiles, "searching")

        if no_results:
            await on_log("info", "LinkedIn reported no more results for this search.")
            break

        if new_on_page == 0:
            consecutive_empty_pages += 1
            if consecutive_empty_pages >= 2 or len(cards) == 0:
                await on_log("info", "No additional unique profiles found — ending pagination.")
                break
        else:
            consecutive_empty_pages = 0

        if len(collected_profiles) >= max_profiles:
            break

        page_num += 1
        page_delay = random.uniform(min(2.5, min_delay), min(5.0, max_delay))
        if await _sleep_interruptible(page_delay, stop_event):
            break

    if not collected_profiles and not stop_event.is_set():
        await on_log(
            "warn",
            "No profiles were extracted from LinkedIn search results. Make sure you are logged in and verify the search query in the browser window.",
        )

    # Phase 2: Visit each profile's /overlay/contact-info/ modal and extract public contact info.
    total_to_check = len(collected_profiles)
    for idx, profile in enumerate(collected_profiles, start=1):
        if stop_event.is_set():
            break

        profile_url = profile["linkedin_url"]
        contact_url = f"{profile_url}/overlay/contact-info/"
        name = profile["name"]

        await on_progress(checked_count, found_count, total_to_check, max_profiles, "extracting")
        await on_log("info", f"Checking ({idx}/{total_to_check}): {name}")

        result: Optional[ContactResult] = None
        try:
            page, ok = await safe_navigate(page, contact_url, timeout_ms=25000)
            if stop_event.is_set() or not ok:
                break

            # Wait for the ACTUAL Contact Info modal content (never match the top-card trigger link).
            wait_contact_ready_js = r"""
            () => {
              const collectRoots = () => {
                const roots = [document];
                const seen = new Set([document]);
                for (let i = 0; i < roots.length && roots.length < 40; i++) {
                  let nodes = [];
                  try { nodes = roots[i].querySelectorAll('*'); } catch { continue; }
                  for (const el of nodes) {
                    if (el.shadowRoot && !seen.has(el.shadowRoot)) {
                      seen.add(el.shadowRoot);
                      roots.push(el.shadowRoot);
                    }
                  }
                }
                return roots;
              };
              const isVisible = (el) => {
                if (!el || el.nodeType !== 1) return false;
                if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return false;
                const s = window.getComputedStyle(el);
                if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                const r = el.getBoundingClientRect();
                return !(r.width === 0 && r.height === 0 && el.offsetParent === null);
              };
              const roots = collectRoots();
              for (const root of roots) {
                try {
                  // Direct mailto / tel links (ignore @linkedin.com).
                  for (const a of root.querySelectorAll('a[href^="mailto:" i], a[href^="tel:" i]')) {
                    const href = (a.getAttribute('href') || '').toLowerCase();
                    if (!href.includes('@linkedin.com') && isVisible(a)) return true;
                  }
                  // Visible dialog containing Contact info + loaded section content.
                  for (const d of root.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .pv-contact-info, section.pv-contact-info__contact-type')) {
                    if (!isVisible(d)) continue;
                    const txt = (d.innerText || d.textContent || '').toLowerCase();
                    if (/\bcontact\s+info\b/.test(txt) && /\b(profile|email|phone|website|twitter|birthday|connected)\b/.test(txt)) {
                      return true;
                    }
                  }
                  // Heading-only modal fallback (must NOT be inside an <a> or <button> trigger!).
                  for (const h of root.querySelectorAll('h1, h2, h3, h4')) {
                    if (h.closest('a, button, [role="button"]')) continue;
                    const t = (h.textContent || '').trim();
                    if (/^contact\s+info$/i.test(t) && isVisible(h)) {
                      const p = h.parentElement && h.parentElement.parentElement;
                      const pt = p ? (p.innerText || p.textContent || '').toLowerCase() : '';
                      if (/\b(profile|email|phone|website|linkedin\.com\/in)\b/.test(pt)) return true;
                    }
                  }
                } catch {}
              }
              return false;
            }
            """
            modal_appeared = False
            try:
                await page.wait_for_function(wait_contact_ready_js, timeout=9000)
                modal_appeared = True
            except Exception:
                modal_appeared = False

            # Fallback: click the "Contact info" trigger link if direct overlay URL didn't open the modal.
            if not modal_appeared:
                try:
                    trigger = page.locator(
                        'a[href*="overlay/contact-info"], '
                        'a#top-card-text-details-contact-info, '
                        'a:has-text("Contact info"), '
                        'button:has-text("Contact info")'
                    ).first
                    if await trigger.count() > 0 and await trigger.is_visible():
                        await trigger.click(timeout=4000)
                        await page.wait_for_function(wait_contact_ready_js, timeout=7000)
                        modal_appeared = True
                except Exception:
                    pass

            # Give async fields (Email / Phone XHR) time to hydrate after the dialog shell mounts.
            await asyncio.sleep(1.2 if modal_appeared else 0.8)

            async def _extract_from_page() -> dict[str, Any]:
                res_data = await page.evaluate(EXTRACT_CONTACT_INFO_JS)
                # Also check child frames if main frame found nothing.
                if not res_data.get("modalFound") or (
                    not res_data.get("email") and not (res_data.get("phones") or [])
                ):
                    for frame in page.frames:
                        if frame == page.main_frame:
                            continue
                        frame_url = (frame.url or "").lower()
                        if not frame_url or frame_url == "about:blank":
                            continue
                        try:
                            fdata = await frame.evaluate(EXTRACT_CONTACT_INFO_JS)
                            if fdata.get("email") or (fdata.get("phones") or []) or (
                                fdata.get("modalFound") and not res_data.get("modalFound")
                            ):
                                res_data = fdata
                                break
                        except Exception:
                            continue
                return res_data

            data = await _extract_from_page()

            # Poll up to 2 more times if modal shell rendered without contact fields yet (async XHR).
            for _ in range(2):
                if data.get("email") or (data.get("phones") or []) or data.get("website") or data.get("twitter"):
                    break
                await asyncio.sleep(1.2)
                data = await _extract_from_page()

            email = _clean_email(data.get("email"))
            phone = _clean_phone_list(data.get("phones") or [])
            website = _clean_external_url(data.get("website"))
            twitter = _clean_external_url(data.get("twitter"))

            # Native Playwright locator fallback (pierces open Shadow DOM reliably).
            if not email:
                try:
                    mail_loc = page.locator('a[href^="mailto:" i]')
                    count = min(await mail_loc.count(), 10)
                    for m_idx in range(count):
                        href = await mail_loc.nth(m_idx).get_attribute("href")
                        candidate = _clean_email(href)
                        if candidate:
                            email = candidate
                            data["modalFound"] = True
                            break
                except Exception:
                    pass

            if not phone:
                try:
                    tel_loc = page.locator('a[href^="tel:" i]')
                    count = min(await tel_loc.count(), 5)
                    tel_vals: list[str] = []
                    for t_idx in range(count):
                        href = await tel_loc.nth(t_idx).get_attribute("href")
                        if href:
                            tel_vals.append(href.replace("tel:", "").replace("TEL:", "").strip())
                    phone = _clean_phone_list(tel_vals)
                    if phone:
                        data["modalFound"] = True
                except Exception:
                    pass

            headline = profile["headline"] or (data.get("fallbackHeadline") or "").strip()
            location = profile["location"] or (data.get("fallbackLocation") or "").strip()
            resolved_name = name if name and name != "Unknown Profile" else (data.get("fallbackName") or name)

            has_contact = bool(email or phone or website or twitter)
            diag = data.get("debugInfo") or {}
            diag_note = (
                f"picked={diag.get('pickedTag')}, score={diag.get('score')}, dialogs={diag.get('visibleDialogs')}, "
                f"shadow={diag.get('shadowRoots')}, mailto={diag.get('mailtoCount')}, preview=\"{diag.get('preview', '')[:120]}\""
                if diag
                else ""
            )
            result = ContactResult(
                name=resolved_name,
                headline=headline,
                location=location,
                linkedin_url=profile_url,
                email=email,
                phone=phone,
                website=website,
                twitter=twitter,
                has_contact_info=has_contact,
                status="found" if has_contact else "skipped",
                error_message=None if data.get("modalFound") else (f"Contact info modal did not render ({diag_note})." if diag_note else "Contact info modal did not render."),
                checked_at=utc_now_iso(),
            )
        except Exception as exc:
            err_msg = str(exc)
            if "Target page, context or browser has been closed" in err_msg:
                await on_log("warn", "Browser was closed during extraction — stopping safely and keeping saved contacts.")
                stop_event.set()
                break
            result = ContactResult(
                name=name,
                headline=profile["headline"],
                location=profile["location"],
                linkedin_url=profile_url,
                has_contact_info=False,
                status="error",
                error_message=err_msg[:240],
                checked_at=utc_now_iso(),
            )
            await on_log("error", f"[ERROR] {name} — {err_msg[:160]}")

        if result is not None:
            checked_count += 1
            if result.has_contact_info:
                found_count += 1
                summary_parts = [p for p in (result.email, result.phone, result.website, result.twitter) if p]
                await on_log("success", f"[FOUND] {result.name} — {' | '.join(summary_parts)}")
            elif result.status != "error":
                note = f" ({diag_note})" if diag_note else (" (modal unavailable)" if result.error_message else "")
                await on_log("skip", f"[NO PUBLIC CONTACT] {result.name}{note}")

            await on_result(result)
            await on_progress(checked_count, found_count, total_to_check, max_profiles, "extracting")

        # Human-like randomized delay between profiles (skipped after the last profile).
        if idx < total_to_check and not stop_event.is_set():
            delay = random.uniform(min_delay, max_delay)
            await on_log("info", f"Waiting {delay:.1f}s before next profile...")
            if await _sleep_interruptible(delay, stop_event):
                break

    stopped = stop_event.is_set()
    final_status = "stopped" if stopped else "completed"
    return {
        "status": final_status,
        "checked_count": checked_count,
        "found_count": found_count,
        "total_collected": total_to_check,
    }
