from __future__ import annotations

import asyncio
import hashlib
import json
import random
import re
from contextlib import suppress
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import parse_qs, quote, unquote, urlparse

from playwright.async_api import BrowserContext, Page, Playwright, async_playwright

from job_matcher import score_job_against_profile, title_matches_query
from models import ContactResult, HiringPostResult, HiringTeamMember, MatchedJobResult, SessionStatus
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


# ---------------------------------------------------------------------------
# LinkedIn Hiring Posts Search & Extraction
# ---------------------------------------------------------------------------

OBFUSCATED_EMAIL_RE = re.compile(
    r"\b([A-Za-z0-9._%+-]+)\s*(?:\[at\]|\(at\)|\{at\}|\bat\b)\s*([A-Za-z0-9-]+(?:\s*(?:\[dot\]|\(dot\)|\{dot\}|\bdot\b|\.)\s*[A-Za-z0-9-]+)+)\b",
    re.IGNORECASE,
)
PLAIN_URL_RE = re.compile(r"https?://[^\s<>\"')\]}]+", re.IGNORECASE)
IGNORED_EMAIL_DOMAINS = ("linkedin.com", "example.com", "domain.com", "sentry.io", "wixpress.com")
BAD_EMAIL_EXTENSIONS = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf")

EXCLUDED_LINKEDIN_PATHS = (
    "/in/",
    "/company/",
    "/school/",
    "/feed/",
    "/hashtag/",
    "/search/",
    "/showcase/",
    "/pulse/",
    "/groups/",
    "/learning/",
    "/messaging/",
    "/notifications/",
    "/mynetwork/",
    "/redir/",
    "/safety/",
    "/uas/",
    "/login",
)

APPLY_URL_KEYWORDS = (
    "apply",
    "career",
    "careers",
    "job",
    "jobs",
    "greenhouse.io",
    "lever.co",
    "ashbyhq.com",
    "workday",
    "myworkdayjobs.com",
    "smartrecruiters.com",
    "workable.com",
    "icims.com",
    "taleo.net",
    "bamboohr.com",
    "breezy.hr",
    "recruitee.com",
    "forms.gle",
    "docs.google.com/forms",
    "typeform.com",
    "airtable.com",
    "tally.so",
    "naukri.com",
    "indeed.com",
    "wellfound.com",
    "instahyre.com",
    "cutshort.io",
    "linkedin.com/jobs",
    "lnkd.in",
    "zohorecruit",
    "darwinbox",
    "keka.com",
    "ripplehire",
    "hirist",
    "foundit",
    "ycombinator.com/jobs",
    "unstop.com",
)

HIRING_POSITIVE_PATTERNS = (
    r"\bwe(?:'re|’re|\s+are)\s+(?:actively\s+)?hiring\b",
    r"\bactively\s+hiring\b",
    r"\bhiring\s+(?:for|a|an|now|immediately)\b",
    r"\b(?:urgent|immediate)\s+(?:hiring|requirement|opening)\b",
    r"\bopen\s+(?:role|roles|position|positions|opportunity|opportunities)\b",
    r"\bjob\s+(?:opening|openings|opportunity|alert)\b",
    r"\b(?:send|share|drop|email|mail|dm)\s+(?:your\s+|me\s+your\s+|updated\s+)?(?:resume|cv|profile)\b",
    r"\bapply\s+(?:now|here|today|at|via|using|link)\b",
    r"\bjoin\s+(?:our|my)\s+team\b",
    r"\blooking\s+for\s+(?:a|an|experienced|talented|passionate|skilled|senior|junior|entry)\b",
    r"\bseeking\s+(?:a|an)\s+[a-z]",
    r"\breferral(?:s)?\s+(?:available|open|for)\b",
    r"\bdm\s+(?:me\s+)?for\s+(?:a\s+)?referral\b",
    r"\b(?:hiringalert|wearehiring|nowhiring|jobopening|jobalert)\b",
    r"\bexp(?:erience)?\s*[:\-–—]\s*\d",
    r"\blocation\s*[:\-–—]",
)

JOB_SEEKER_NEGATIVE_PATTERNS = (
    r"#?opentowork\b",
    r"\bopen\s+to\s+work\b",
    r"\bi(?:'m|’m|\s+am)\s+(?:actively\s+)?looking\s+for\s+(?:a|new|my\s+next)\b",
    r"\bactively\s+looking\s+for\s+(?:a\s+)?(?:new\s+)?(?:job|role|opportunity|switch)\b",
    r"\bseeking\s+(?:a\s+)?new\s+(?:role|opportunity|challenge)\b",
    r"\bplease\s+(?:refer|consider)\s+me\b",
    r"\bkindly\s+refer\s+me\b",
    r"\bavailable\s+to\s+join\s+immediately\b",
    r"\bnotice\s+period\s*[:\-–—]?\s*(?:immediate|serving|\d)",
    r"\bmy\s+resume\b",
    r"\bhelp\s+me\s+(?:find|land)\s+a\s+job\b",
)


def _is_valid_contact_email(candidate: str) -> bool:
    if not candidate or "@" not in candidate:
        return False
    low = candidate.lower().strip(".,;:!?()[]{}<>\"'")
    if low.endswith(BAD_EMAIL_EXTENSIONS):
        return False
    if not EMAIL_RE.fullmatch(low):
        return False
    domain = low.split("@", 1)[1]
    if any(domain == d or domain.endswith(f".{d}") for d in IGNORED_EMAIL_DOMAINS):
        return False
    return True


def extract_post_emails(text: str, mailto_hrefs: Optional[list[str]] = None) -> list[str]:
    """Extract and deduplicate valid email addresses from mailto links and post text."""
    found: list[str] = []
    seen: set[str] = set()

    def _add(raw: str) -> None:
        cleaned = raw.strip().strip(".,;:!?()[]{}<>\"'")
        if cleaned.lower().startswith("mailto:"):
            cleaned = cleaned[7:].split("?", 1)[0].strip()
        if not _is_valid_contact_email(cleaned):
            return
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            found.append(cleaned)

    for href in mailto_hrefs or []:
        if href:
            _add(href)

    if text:
        for match in EMAIL_RE.findall(text):
            _add(match)
        # Only decode obfuscated emails when explicit markers like [at]/(at)/dot are present.
        for match in OBFUSCATED_EMAIL_RE.finditer(text):
            raw_segment = match.group(0)
            if not re.search(r"(\[at\]|\(at\)|\{at\}|\[dot\]|\(dot\)|\{dot\})", raw_segment, re.IGNORECASE):
                continue
            local = match.group(1)
            domain_raw = match.group(2)
            domain = re.sub(r"\s*(?:\[dot\]|\(dot\)|\{dot\}|\bdot\b)\s*", ".", domain_raw, flags=re.IGNORECASE)
            domain = re.sub(r"\s*\.\s*", ".", domain).strip(".")
            candidate = f"{local}@{domain}"
            _add(candidate)

    return found


def unwrap_linkedin_url(raw_url: str) -> Optional[str]:
    """Normalize external URLs and unwrap LinkedIn redirect wrappers."""
    if not raw_url:
        return None
    cleaned = raw_url.strip().rstrip(".,;:!?)]}>\"'")
    if not cleaned:
        return None
    if cleaned.lower().startswith(("mailto:", "tel:", "javascript:")):
        return None
    if cleaned.startswith("//"):
        cleaned = f"https:{cleaned}"

    try:
        parsed = urlparse(cleaned)
    except ValueError:
        return None

    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None

    host = parsed.netloc.lower()
    path = parsed.path or ""

    # Unwrap LinkedIn external redirect wrappers.
    if "linkedin.com" in host and (
        path.startswith("/redir/redirect") or path.startswith("/safety/go")
    ):
        qs = parse_qs(parsed.query)
        target = (qs.get("url") or qs.get("u") or [None])[0]
        if target:
            return unwrap_linkedin_url(unquote(target))
        return None

    # Exclude internal LinkedIn navigation links (keep /jobs/!).
    if "linkedin.com" in host:
        if path.startswith("/jobs/"):
            return cleaned
        if any(path.startswith(prefix) for prefix in EXCLUDED_LINKEDIN_PATHS):
            return None
        return None

    return cleaned


def _score_apply_url(url: str) -> int:
    low = url.lower()
    score = 0
    if any(kw in low for kw in ("greenhouse.io", "lever.co", "ashbyhq.com", "myworkdayjobs.com", "smartrecruiters.com", "workable.com", "linkedin.com/jobs", "forms.gle", "docs.google.com/forms", "typeform.com", "zohorecruit", "darwinbox")):
        score += 50
    elif any(kw in low for kw in ("apply", "career", "careers", "/jobs", "job=", "jobid")):
        score += 35
    elif any(kw in low for kw in ("lnkd.in", "bit.ly", "tinyurl", "naukri.com", "indeed.com", "wellfound.com", "instahyre.com", "cutshort.io", "unstop.com")):
        score += 20
    # Slight penalty for bare homepages with no path.
    parsed = urlparse(url)
    if parsed.path in ("", "/"):
        score -= 10
    if any(bad in low for bad in ("youtube.com", "youtu.be", "instagram.com", "facebook.com", "twitter.com", "x.com", "medium.com")):
        score -= 40
    return score


def extract_post_links(raw_links: list[str], post_text: str) -> tuple[Optional[str], list[str]]:
    """Return (best_apply_link, all_external_links) from anchors and plain text URLs."""
    candidates: list[str] = []
    seen: set[str] = set()

    def _add(raw: str) -> None:
        normalized = unwrap_linkedin_url(raw)
        if not normalized:
            return
        if normalized not in seen:
            seen.add(normalized)
            candidates.append(normalized)

    for raw in raw_links:
        _add(raw)

    for match in PLAIN_URL_RE.findall(post_text or ""):
        _add(match)

    if not candidates:
        return None, []

    ranked = sorted(
        enumerate(candidates),
        key=lambda item: (-_score_apply_url(item[1]), item[0]),
    )
    best_idx, best_url = ranked[0]
    best_score = _score_apply_url(best_url)
    # Return the highest-scoring link (even if generic external URL, except strongly social-media links).
    apply_link = best_url if best_score >= -5 else None
    ordered_links = [candidates[best_idx]] + [u for i, u in enumerate(candidates) if i != best_idx]
    return apply_link, ordered_links[:10]


def parse_post_experience(text: str) -> Optional[str]:
    """Extract required experience string from a hiring post when specified."""
    if not text:
        return None
    normalized = text.replace("–", "-").replace("—", "-")
    matches: list[str] = []
    seen: set[str] = set()

    def _add(val: str) -> None:
        cleaned = re.sub(r"\s+", " ", val).strip(" .,;:-")
        if not cleaned:
            return
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            matches.append(cleaned)

    # e.g. "1-3 years", "0 to 2+ yrs", "2 - 5 YOE"
    for m in re.finditer(
        r"\b(\d{1,2}(?:\.\d)?\s*(?:-|to)\s*\d{1,2}(?:\.\d)?\s*\+?\s*(?:years?|yrs?|yoe)(?:\s+of\s+experience)?)\b",
        normalized,
        re.IGNORECASE,
    ):
        _add(m.group(1))

    # e.g. "2+ years", "min 3 years", "minimum of 1 year", "at least 2 yrs"
    for m in re.finditer(
        r"\b((?:(?:min(?:imum)?(?:\s+of)?|at\s+least)\s+)?\d{1,2}(?:\.\d)?\s*\+?\s*(?:years?|yrs?|yoe)\s*(?:of\s+(?:relevant\s+|hands[- ]on\s+)?experience|\+)?)\b",
        normalized,
        re.IGNORECASE,
    ):
        snippet = m.group(1).strip()
        # Avoid bare "2 years" if it's already covered by a range match or lacks exp/+ context.
        if re.fullmatch(r"\d{1,2}(?:\.\d)?\s*(?:years?|yrs?)", snippet, re.IGNORECASE):
            start = max(0, m.start() - 28)
            context = normalized[start:m.start()].lower()
            if not re.search(r"(exp(?:erience)?|min|least|require|with)\b", context):
                continue
        if any(snippet.lower() in existing.lower() for existing in matches):
            continue
        _add(snippet)

    # e.g. "Experience: 1-3" or "Exp: 2+ yrs"
    for m in re.finditer(
        r"\b(?:exp(?:erience)?|yoe)\s*[:\-]\s*(\d{1,2}(?:\.\d)?(?:\s*(?:-|to)\s*\d{1,2}(?:\.\d)?)?\s*\+?\s*(?:years?|yrs?|y)?)\b",
        normalized,
        re.IGNORECASE,
    ):
        val = m.group(1).strip()
        if any(val.lower() in existing.lower() for existing in matches):
            continue
        if re.fullmatch(r"\d{1,2}(?:\s*(?:-|to)\s*\d{1,2})?\+?", val):
            val = f"{val} years"
        _add(val)

    # Fresher / entry-level signals
    if re.search(r"\b(freshers?|fresh\s+graduates?|new\s+grads?|entry[- ]level|0\s+experience|no\s+(?:prior\s+)?experience)\b", normalized, re.IGNORECASE):
        if not any("fresher" in existing.lower() or "entry" in existing.lower() for existing in matches):
            _add("Fresher / Entry-level")

    if not matches:
        return None
    return "; ".join(matches[:2])


def is_hiring_post(text: str, emails: list[str], apply_link: Optional[str]) -> bool:
    """Classify whether a LinkedIn post is trying to hire people (vs. job-seeking or general chatter)."""
    if not text or len(text.strip()) < 20:
        return False
    low = text.lower()
    pos_hits = sum(1 for pat in HIRING_POSITIVE_PATTERNS if re.search(pat, low, re.IGNORECASE))
    neg_hits = sum(1 for pat in JOB_SEEKER_NEGATIVE_PATTERNS if re.search(pat, low, re.IGNORECASE))

    if neg_hits >= 1 and pos_hits == 0:
        return False
    if neg_hits >= 2 and pos_hits < 2:
        return False
    if pos_hits >= 1:
        return True
    if (emails or apply_link) and re.search(r"\b(hiring|role|position|opening|resume|cv|referral|candidate|intern|engineer|developer|analyst|manager|designer|scientist)\b", low):
        return neg_hits == 0
    return False


_ROLE_NOISE_END_RE = re.compile(
    r"\s+(?:at|in|for\s+our|with|who|to\s+join|based\s+in|location|experience|exp|ctc|salary|remote|hybrid|onsite|on-site|immediate|urgent|dm\s+me|send|share|apply)\b.*$",
    re.IGNORECASE,
)
_ROLE_BAD_EXACT = {
    "someone",
    "candidates",
    "candidate",
    "people",
    "talent",
    "individuals",
    "freshers",
    "professionals",
    "immediate joiner",
    "immediate joiners",
    "our team",
    "my team",
    "multiple roles",
    "multiple positions",
    "various roles",
    "now",
    "alert",
    "alerts",
    "immediately",
    "urgently",
    "today",
    "fast",
    "team",
    "manager",
}


def _clean_role_candidate(raw: str) -> Optional[str]:
    cleaned = re.sub(r"[#*•·|📌🚀🔥✅👉👇💼📍📧🎯✨]+", " ", raw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" :-–—.,;!?[]\"'")
    cleaned = _ROLE_NOISE_END_RE.sub("", cleaned).strip(" :-–—.,;!?[]\"'")
    cleaned = re.sub(r"^(?:a|an|the|our|for|multiple)\s+", "", cleaned, flags=re.IGNORECASE).strip()
    # Balance parentheses rather than stripping only the closing one.
    if cleaned.count("(") > cleaned.count(")"):
        cleaned = f"{cleaned})"
    elif cleaned.count(")") > cleaned.count("("):
        cleaned = cleaned.rstrip(")").strip()
    if len(cleaned) < 2 or len(cleaned) > 75:
        return None
    low = cleaned.lower()
    if low in _ROLE_BAD_EXACT or low.startswith(("alert ", "alerts ", "now ", "immediately ", "urgently ")):
        return None
    if re.search(r"https?://|@", cleaned):
        return None
    if len(cleaned.split()) > 9:
        return None
    # Must contain at least two letters.
    if len(re.findall(r"[A-Za-z]", cleaned)) < 2:
        return None
    return cleaned


def extract_post_role_title(text: str, search_query: str = "") -> Optional[str]:
    """Extract the most likely open role title from a hiring post."""
    if not text:
        return None

    patterns = (
        # Explicit labeled lines: "Role: Data Engineer", "Position - SDE 1"
        r"(?:^|\n)\s*(?:role|position|job\s+title|title|opening(?:\s+for)?|vacancy(?:\s+for)?|profile|designation)\s*[:\-–—]\s*([^\n]{2,90})",
        # Prose hiring statements: "We are hiring a Senior Data Engineer" / "Hiring SDE-1 (Backend) —"
        r"\b(?:we(?:'re|’re|\s+are)\s+(?:actively\s+)?hiring(?:\s+for)?|actively\s+hiring(?:\s+for)?|now\s+hiring(?:\s+for)?|hiring(?:\s+for|\s*[:\-–—])?|openings?\s+for\s*[:\-–—]?|open\s+(?:role|position)\s*(?:for|:|-)|looking\s+for|seeking|recruiting\s+for)\s+(?:(?:an?|the)\s+)?([^\n.,;!?|•–—]{2,90})",
    )

    for pattern in patterns:
        for m in re.finditer(pattern, text, re.IGNORECASE):
            candidate = _clean_role_candidate(m.group(1))
            if candidate:
                return candidate

    # Fallback: check if a line closely mentions the searched title.
    clean_query = re.sub(r"\bhiring\b", "", search_query or "", flags=re.IGNORECASE).strip()
    if clean_query:
        query_escaped = re.escape(clean_query)
        m = re.search(rf"\b([A-Za-z0-9+/.-]*\s*{query_escaped}(?:\s*(?:I{1,3}|[1-3]|Engineer|Developer|Intern|Manager|Lead|Analyst|Scientist))?)\b", text, re.IGNORECASE)
        if m:
            candidate = _clean_role_candidate(m.group(1))
            if candidate:
                return candidate

    return None


EXPAND_MORE_POSTS_JS = r"""
() => {
  let clicked = 0;
  const buttons = document.querySelectorAll('button, span[role="button"]');
  for (const btn of buttons) {
    const label = (btn.innerText || btn.textContent || '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (
      /^(…|\.{1,3})?\s*(see\s+)?more$/.test(label) ||
      (aria.includes('see more') && label.length <= 16)
    ) {
      // Skip pagination / navigation buttons.
      if (btn.closest('header, nav, footer')) continue;
      if (label.includes('result') || label.includes('comment') || label.includes('repl')) continue;
      try {
        btn.click();
        clicked += 1;
      } catch {}
    }
  }
  return clicked;
}
"""


EXTRACT_POSTS_JS = r"""
() => {
  const cleanText = (s) => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const cleanLine = (s) => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();

  const cardSelectors = [
    'div.feed-shared-update-v2',
    'div[data-urn*="urn:li:activity:"]',
    'div[data-id*="urn:li:activity:"]',
    'div[data-view-name="feed-full-update"]',
    'li.artdeco-card',
    'div.reusable-search__result-container',
    'div[role="listitem"]',
  ];

  let cards = [];
  for (const sel of cardSelectors) {
    const found = Array.from(document.querySelectorAll(sel)).filter((el) => {
      if (el.closest('header, nav, footer, aside')) return false;
      const text = cleanLine(el.innerText || el.textContent || '');
      if (text.length < 40) return false;
      // Exclude wrapper cards that contain multiple inner feed cards.
      if (el.querySelectorAll('div.feed-shared-update-v2, div[data-urn*="urn:li:activity:"]').length > 1) return false;
      return true;
    });
    if (found.length >= 1) {
      cards = found;
      break;
    }
  }

  // Filter out nested duplicates keeping outermost unique post card.
  const uniqueCards = [];
  for (const card of cards) {
    if (uniqueCards.some((prev) => prev.contains(card) || card.contains(prev))) continue;
    uniqueCards.push(card);
  }

  const results = [];
  const seenKeys = new Set();

  for (const card of uniqueCards) {
    // 1. Identify post URN / canonical URL (handles classic + newer SDUI LinkedIn DOM).
    const URN_RE = /urn:li:(activity|ugcPost|share):(\d+)/i;
    const findUrnInNode = (node) => {
      if (!node || !node.getAttribute) return '';
      for (const attr of ['data-urn', 'data-id', 'data-chameleon-result-urn', 'data-entity-urn', 'data-activity-urn', 'componentkey', 'data-view-tracking-scope']) {
        const val = node.getAttribute(attr) || '';
        const m = val.match(URN_RE);
        if (m) return `urn:li:${m[1]}:${m[2]}`;
      }
      return '';
    };

    let urn = findUrnInNode(card);
    if (!urn) {
      let parent = card.parentElement;
      for (let depth = 0; parent && depth < 3; depth += 1) {
        if (['MAIN', 'BODY', 'HTML'].includes(parent.tagName)) break;
        const found = findUrnInNode(parent);
        if (found) {
          urn = found;
          break;
        }
        parent = parent.parentElement;
      }
    }
    if (!urn) {
      const innerUrnNodes = card.querySelectorAll('[data-urn*="urn:li:"], [data-id*="urn:li:"], [data-chameleon-result-urn*="urn:li:"], [data-entity-urn*="urn:li:"], [componentkey*="urn:li:"]');
      for (const node of innerUrnNodes) {
        const found = findUrnInNode(node);
        if (found) {
          urn = found;
          break;
        }
      }
    }

    let postUrl = '';
    const postLink = card.querySelector('a[href*="/feed/update/"], a[href*="/posts/"], a[href*="/activity/"]');
    if (postLink) {
      try {
        const u = new URL(postLink.getAttribute('href'), 'https://www.linkedin.com');
        postUrl = `${u.origin}${u.pathname}`;
      } catch {}
    }

    // Fallback: inspect outerHTML / innerHTML for embedded update URLs or URNs.
    if (!postUrl || !urn) {
      const html = card.outerHTML || '';
      if (!postUrl) {
        const directPostMatch = html.match(/https?:\/\/(?:www\.)?linkedin\.com\/(?:feed\/update\/urn:li:(?:activity|ugcPost|share):\d+|posts\/[A-Za-z0-9._%-]+)/i);
        if (directPostMatch) {
          postUrl = directPostMatch[0].split('?')[0].split('"')[0];
        }
      }
      if (!urn) {
        const htmlUrnMatch = html.match(URN_RE);
        if (htmlUrnMatch) {
          urn = `urn:li:${htmlUrnMatch[1]}:${htmlUrnMatch[2]}`;
        }
      }
      // Decode URL-encoded URNs inside tracking/share links (e.g. urn%3Ali%3Aactivity%3A1234).
      if (!urn) {
        const encUrnMatch = html.match(/urn%3Ali%3A(activity|ugcPost|share)%3A(\d+)/i);
        if (encUrnMatch) {
          urn = `urn:li:${encUrnMatch[1]}:${encUrnMatch[2]}`;
        }
      }
    }

    if (!postUrl && urn) {
      postUrl = `https://www.linkedin.com/feed/update/${urn}/`;
    }

    // 2. Author info.
    let authorName = '';
    let authorUrl = '';
    let authorHeadline = '';
    const actorLink =
      card.querySelector('.update-components-actor__meta-link, a.app-aware-link[href*="/in/"], a[href*="/company/"]') ||
      card.querySelector('a[href*="/in/"]');

    if (actorLink) {
      const href = actorLink.getAttribute('href') || '';
      try {
        const u = new URL(href, 'https://www.linkedin.com');
        if (u.pathname.startsWith('/in/') || u.pathname.startsWith('/company/')) {
          authorUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
        }
      } catch {}
    }

    const nameEl = card.querySelector(
      '.update-components-actor__title span[aria-hidden="true"], .update-components-actor__name span[aria-hidden="true"], .feed-shared-actor__name'
    );
    if (nameEl) {
      authorName = cleanLine(nameEl.innerText || nameEl.textContent || '');
    } else if (actorLink) {
      const rawName = cleanLine(actorLink.innerText || actorLink.textContent || '');
      authorName = rawName.split('•')[0].replace(/\s*Verified.*$/i, '').trim();
    }
    if (!authorName) authorName = 'Unknown Author';

    const descEl = card.querySelector(
      '.update-components-actor__description span[aria-hidden="true"], .update-components-actor__description, .feed-shared-actor__description'
    );
    if (descEl) {
      authorHeadline = cleanLine(descEl.innerText || descEl.textContent || '');
    }

    // 3. Posted time.
    let postedText = '';
    const subDescEl = card.querySelector(
      '.update-components-actor__sub-description span[aria-hidden="true"], .update-components-actor__sub-description, time'
    );
    if (subDescEl) {
      const rawSub = cleanLine(subDescEl.innerText || subDescEl.textContent || '');
      postedText = rawSub.split('•')[0].trim().slice(0, 40);
    }

    // 4. Main post text.
    const bodyEl = card.querySelector(
      '.feed-shared-update-v2__description, .update-components-text, .feed-shared-text, [data-test-id="main-feed-activity-card__commentary"]'
    );
    let postText = bodyEl
      ? cleanText(bodyEl.innerText || bodyEl.textContent || '')
      : cleanText(card.innerText || card.textContent || '');

    // Strip trailing "…more" / "see more" noise from captured text.
    postText = postText.replace(/\n?\s*(?:…|\.{1,3})?\s*(?:see\s+)?more\s*$/i, '').trim();

    if (!postText || postText.length < 20) continue;

    // 5. Collect anchor hrefs inside post body + embedded cards (excluding actor header & social bar).
    const links = [];
    const mailtos = [];
    const linkScopes = card.querySelectorAll(
      '.feed-shared-update-v2__description a[href], .update-components-text a[href], .feed-shared-text a[href], .update-components-article a[href], .feed-shared-article a[href], .feed-shared-external-link a[href], .update-components-entity a[href], a[href^="mailto:" i], a[href*="/jobs/view/"], a[href*="lnkd.in"], a[href*="/redir/redirect"]'
    );
    for (const a of linkScopes) {
      const href = a.getAttribute('href') || '';
      if (!href) continue;
      if (href.toLowerCase().startsWith('mailto:')) {
        mailtos.push(href);
      } else {
        try {
          const abs = new URL(href, 'https://www.linkedin.com').toString();
          links.push(abs);
        } catch {
          links.push(href);
        }
      }
    }

    // Fallback: if no scoped links found, check all anchors inside card excluding actor/social bars.
    if (links.length === 0) {
      for (const a of card.querySelectorAll('a[href]')) {
        if (a.closest('.update-components-actor, .feed-shared-social-action-bar, .social-details-social-counts')) continue;
        const href = a.getAttribute('href') || '';
        if (!href) continue;
        if (href.toLowerCase().startsWith('mailto:')) {
          mailtos.push(href);
        } else {
          try {
            links.push(new URL(href, 'https://www.linkedin.com').toString());
          } catch {}
        }
      }
    }

    const dedupeKey = postUrl || urn || `${authorUrl || authorName}::${postText.slice(0, 120)}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    results.push({
      urn,
      post_url: postUrl || null,
      author_name: authorName,
      author_headline: authorHeadline,
      author_url: authorUrl || null,
      posted_text: postedText,
      post_text: postText.slice(0, 5000),
      raw_links: links,
      mailto_hrefs: mailtos,
    });
  }

  const pageText = cleanLine((document.querySelector('main') || document.body).innerText || '');
  const noResults =
    Boolean(document.querySelector('.search-reusable-search-no-results')) ||
    (/no results found/i.test(pageText) && results.length === 0);

  return { posts: results, noResults };
}
"""


async def run_linkedin_post_scrape(
    *,
    browser_manager: BrowserManager,
    query: str,
    max_posts: int,
    date_posted: str,
    sort_by: str,
    include_hiring_keyword: bool,
    only_hiring: bool,
    min_delay: float,
    max_delay: float,
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: Callable[[str, str], Awaitable[None]],
    on_progress: Callable[[int, int, int, int, str], Awaitable[None]],
    on_post_result: Callable[[HiringPostResult], Awaitable[None]],
    on_login_required: Callable[[str], Awaitable[None]],
) -> dict[str, Any]:
    """
    Search LinkedIn Content (Posts) for a role title, detect hiring posts,
    and extract role title, experience, email(s), and apply link.
    """
    checked_count = 0
    found_count = 0
    seen_post_keys: set[str] = set()

    effective_query = query.strip()
    if include_hiring_keyword and not re.search(r"\bhiring\b", effective_query, re.IGNORECASE):
        effective_query = f"{effective_query} hiring"

    async def wait_for_manual_login(page_ref: Page, target_url: str, reason: str) -> Optional[Page]:
        browser_manager.mark_auth_state(False, reason)
        resume_event.clear()
        await on_login_required(reason)
        await on_log("auth", f"Paused: {reason} Complete login in the browser window, then click 'I've Logged In — Resume'.")
        with suppress(Exception):
            await page_ref.bring_to_front()

        while not resume_event.is_set() and not stop_event.is_set():
            await asyncio.sleep(0.35)

        if stop_event.is_set():
            return None

        resume_event.clear()
        await on_log("info", "Resuming post search — checking LinkedIn session...")
        new_page = await browser_manager.get_primary_page()
        with suppress(Exception):
            await new_page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
        await asyncio.sleep(1.5)
        return new_page

    query_params = [f"keywords={quote(effective_query)}"]
    if sort_by == "date_posted":
        query_params.append('sortBy=%22date_posted%22')
    if date_posted in ("past-24h", "past-week", "past-month"):
        query_params.append(f'datePosted=%22{date_posted}%22')
    search_url = f"https://www.linkedin.com/search/results/content/?{'&'.join(query_params)}"

    await on_log("info", f"Searching LinkedIn posts for: \"{effective_query}\" (date={date_posted}, sort={sort_by})")
    page = await browser_manager.get_primary_page()

    # Navigate safely with login wall pause/resume.
    nav_ok = False
    for attempt in range(4):
        if stop_event.is_set():
            break
        try:
            await page.goto(search_url, wait_until="domcontentloaded", timeout=30000)
        except Exception as exc:
            err_text = str(exc)
            if "Target page, context or browser has been closed" in err_text or page.is_closed():
                await on_log("warn", "Browser tab was closed — reopening persistent LinkedIn window...")
                page = await browser_manager.get_primary_page()
                await page.goto(search_url, wait_until="domcontentloaded", timeout=30000)
            else:
                await on_log("error", f"Failed loading LinkedIn post search: {err_text}")
                break

        await asyncio.sleep(1.4)
        if not await is_auth_wall(page):
            live_auth = await browser_manager.refresh_live_auth_state()
            if live_auth is True:
                browser_manager.mark_auth_state(True, "Authenticated LinkedIn session verified.")
            nav_ok = True
            break

        reason = (
            "LinkedIn verification/checkpoint detected."
            if "/checkpoint" in (page.url or "").lower() or "/challenge" in (page.url or "").lower()
            else "LinkedIn login required."
        )
        if attempt == 3:
            await on_log("error", "Auth wall persisted after multiple resume attempts. Stopping job safely.")
            break
        resumed = await wait_for_manual_login(page, search_url, reason)
        if resumed is None:
            break
        page = resumed

    if not nav_ok or stop_event.is_set():
        return {
            "status": "stopped" if stop_event.is_set() else "error",
            "checked_count": checked_count,
            "found_count": found_count,
            "total_collected": checked_count,
        }

    # Wait briefly for feed cards to hydrate.
    with suppress(Exception):
        await page.wait_for_selector(
            'div.feed-shared-update-v2, div[data-urn*="urn:li:activity:"], div[data-view-name="feed-full-update"], .search-reusable-search-no-results',
            timeout=12000,
        )

    stagnant_rounds = 0
    max_scroll_rounds = max(25, max_posts * 2)
    emitted_count = 0

    SCROLL_POSTS_JS = r"""
    () => {
      const cardSelectors = [
        'div.feed-shared-update-v2',
        'div[data-urn*="urn:li:activity:"]',
        'div[data-id*="urn:li:activity:"]',
        'div[data-view-name="feed-full-update"]',
        'li.artdeco-card',
        'div.reusable-search__result-container',
        'div[role="listitem"]',
      ];
      let matchedSelector = 'none';
      let cards = [];
      for (const sel of cardSelectors) {
        const found = Array.from(document.querySelectorAll(sel)).filter((el) => {
          if (el.closest('header, nav, footer, aside')) return false;
          const t = (el.innerText || el.textContent || '').trim();
          return t.length >= 40;
        });
        if (found.length >= 1) {
          cards = found;
          matchedSelector = sel;
          break;
        }
      }

      // 1. Click visible "Show more results" / "Load more" / "See more results" controls first.
      let clickedMore = false;
      let clickedLabel = '';
      const controls = document.querySelectorAll('button, [role="button"]');
      for (const btn of controls) {
        if (btn.closest('header, nav')) continue;
        const style = window.getComputedStyle(btn);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const label = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (/^(show\s+more(\s+results)?|see\s+more\s+results|load\s+more(\s+results)?|more\s+results)$/i.test(label)) {
          try {
            btn.scrollIntoView({ behavior: 'instant', block: 'center' });
            btn.click();
            clickedMore = true;
            clickedLabel = label;
            break;
          } catch {}
        }
      }

      // 2. Scroll the actual scrollable container(s) (LinkedIn SDUI often scrolls <main> / #workspace, NOT window!).
      const candidates = new Set();
      if (document.scrollingElement) candidates.add(document.scrollingElement);
      candidates.add(document.documentElement);
      candidates.add(document.body);
      for (const sel of ['main', '#workspace', '.scaffold-layout__main', '.scaffold-layout__list', '[data-sdui-screen]', '.search-results-container', '.scaffold-finite-scroll']) {
        for (const el of document.querySelectorAll(sel)) candidates.add(el);
      }
      if (cards.length > 0) {
        let cur = cards[cards.length - 1].parentElement;
        for (let i = 0; cur && i < 12; i += 1) {
          candidates.add(cur);
          cur = cur.parentElement;
        }
      }

      const scrolled = [];
      for (const el of candidates) {
        if (!el || typeof el.scrollHeight !== 'number' || typeof el.clientHeight !== 'number') continue;
        if (el.scrollHeight <= el.clientHeight + 40) continue;
        const isRoot = el === document.documentElement || el === document.body || el === document.scrollingElement;
        const oy = isRoot ? 'auto' : window.getComputedStyle(el).overflowY;
        if (!isRoot && !['auto', 'scroll', 'overlay'].includes(oy)) continue;
        const before = Math.round(el.scrollTop || 0);
        el.scrollTop = el.scrollHeight;
        // Dispatch scroll event for listeners that don't rely solely on IntersectionObserver.
        el.dispatchEvent(new Event('scroll', { bubbles: false }));
        const after = Math.round(el.scrollTop || 0);
        const tag = el.id ? `#${el.id}` : el.tagName.toLowerCase();
        scrolled.push({ tag, before, after, max: Math.round(el.scrollHeight - el.clientHeight) });
      }

      // 3. Also explicitly scroll the last card into view (triggers IntersectionObserver sentinels).
      let mousePoint = { x: 640, y: 500 };
      if (cards.length > 0) {
        const last = cards[cards.length - 1];
        try {
          last.scrollIntoView({ behavior: 'instant', block: 'end' });
        } catch {}
        const rect = last.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          mousePoint = {
            x: Math.max(100, Math.min(window.innerWidth - 100, Math.round(rect.left + rect.width / 2))),
            y: Math.max(120, Math.min(window.innerHeight - 120, Math.round(rect.top + Math.min(rect.height / 2, 200)))),
          };
        }
      }

      // Also check LinkedIn classic pagination "Next" button if present.
      let clickedNextPage = false;
      const nextBtn = document.querySelector('button[aria-label="Next"], button.artdeco-pagination__button--next:not([disabled])');
      if (!clickedMore && nextBtn && !nextBtn.disabled) {
        const rect = nextBtn.getBoundingClientRect();
        if (rect.width > 0 || nextBtn.offsetParent !== null) {
          try {
            nextBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
            nextBtn.click();
            clickedNextPage = true;
          } catch {}
        }
      }

      // Check for any visible bottom-of-feed loading spinner or end-of-results text.
      const bodyText = (document.querySelector('main') || document.body).innerText || '';
      const hasEndMarker = /you['’]ve\s+seen\s+all\s+results|no\s+more\s+results/i.test(bodyText);

      // Compute primary container for diagnostic logging.
      const primary = scrolled.sort((a, b) => b.max - a.max)[0] || null;
      return {
        cardCount: cards.length,
        matchedSelector,
        clickedMore,
        clickedLabel,
        clickedNextPage,
        hasEndMarker,
        mousePoint,
        primary,
        scrolledCount: scrolled.length,
      };
    }
    """

    COUNT_CARDS_JS = r"""
    () => {
      const cardSelectors = [
        'div.feed-shared-update-v2',
        'div[data-urn*="urn:li:activity:"]',
        'div[data-id*="urn:li:activity:"]',
        'div[data-view-name="feed-full-update"]',
        'li.artdeco-card',
        'div.reusable-search__result-container',
        'div[role="listitem"]',
      ];
      for (const sel of cardSelectors) {
        const found = Array.from(document.querySelectorAll(sel)).filter((el) => {
          if (el.closest('header, nav, footer, aside')) return false;
          return (el.innerText || el.textContent || '').trim().length >= 40;
        });
        if (found.length >= 1) return found.length;
      }
      return 0;
    }
    """

    # Try to keep already-seen post URLs matched cleanly and log first card selector once.
    logged_scroll_diag = False

    for scroll_round in range(1, max_scroll_rounds + 1):
        if stop_event.is_set() or emitted_count >= max_posts:
            break

        await on_progress(checked_count, found_count, emitted_count, max_posts, "scanning_posts")

        # Expand truncated "…more" buttons so hidden emails/apply links become visible.
        with suppress(Exception):
            expanded = await page.evaluate(EXPAND_MORE_POSTS_JS)
            if expanded:
                await asyncio.sleep(0.55)

        try:
            extracted = await page.evaluate(EXTRACT_POSTS_JS)
        except Exception as exc:
            await on_log("warn", f"Error parsing posts on scroll {scroll_round}: {exc}")
            extracted = {"posts": [], "noResults": False}

        raw_posts = extracted.get("posts", []) or []
        no_results = bool(extracted.get("noResults", False))
        new_in_round = 0

        for raw in raw_posts:
            if stop_event.is_set() or emitted_count >= max_posts:
                break

            post_text = (raw.get("post_text") or "").strip()
            post_url = raw.get("post_url")
            urn = (raw.get("urn") or "").strip()
            author_name = (raw.get("author_name") or "Unknown Author").strip()
            author_headline = (raw.get("author_headline") or "").strip()
            author_url = raw.get("author_url")
            posted_text = (raw.get("posted_text") or "").strip()
            raw_key = post_url or urn or f"{author_url or author_name}::{post_text[:140]}"
            post_key = hashlib.sha1(raw_key.encode("utf-8", errors="ignore")).hexdigest()[:24]

            if post_key in seen_post_keys:
                continue
            seen_post_keys.add(post_key)
            new_in_round += 1

            emails = extract_post_emails(post_text, raw.get("mailto_hrefs") or [])
            apply_link, all_links = extract_post_links(raw.get("raw_links") or [], post_text)
            experience = parse_post_experience(post_text)
            role_title = extract_post_role_title(post_text, query)
            hiring = is_hiring_post(post_text, emails, apply_link)

            checked_count += 1
            if only_hiring and not hiring:
                await on_log("skip", f"[SKIP] {author_name} — not classified as a hiring post")
                continue

            primary_email = emails[0] if emails else None
            has_contact = bool(primary_email or apply_link)
            if has_contact:
                found_count += 1

            result = HiringPostResult(
                post_key=post_key,
                author_name=author_name,
                author_headline=author_headline,
                author_url=author_url,
                post_url=post_url,
                posted_text=posted_text,
                role_title=role_title,
                experience=experience,
                email=primary_email,
                emails=emails,
                apply_link=apply_link,
                all_links=all_links,
                is_hiring=hiring,
                post_text=post_text,
                has_contact_info=has_contact,
                status="found" if has_contact else "skipped",
                checked_at=utc_now_iso(),
            )
            emitted_count += 1
            await on_post_result(result)

            details = []
            if role_title:
                details.append(f"Role: {role_title}")
            if experience:
                details.append(f"Exp: {experience}")
            if primary_email:
                details.append(f"Email: {', '.join(emails[:2])}")
            if apply_link:
                details.append("Apply link found")
            summary_text = " | ".join(details) if details else "no email/apply link detected"
            await on_log(
                "success" if has_contact else "info",
                f"[{'FOUND' if has_contact else 'HIRING'}] {author_name} — {summary_text}",
            )
            await on_progress(checked_count, found_count, emitted_count, max_posts, "scanning_posts")

        if no_results:
            await on_log("info", "LinkedIn reported no more posts for this search.")
            break

        if emitted_count >= max_posts:
            await on_log("info", f"Reached target of {max_posts} post(s).")
            break

        # Scroll ALL scrollable containers (including inner SDUI <main>/#workspace), dispatch real mouse wheel, and click "Show more results".
        cards_before = len(raw_posts)
        scroll_info: dict[str, Any] = {}
        try:
            scroll_info = await page.evaluate(SCROLL_POSTS_JS)
        except Exception as exc:
            await on_log("warn", f"Scroll error on round {scroll_round}: {exc}")

        if not logged_scroll_diag and scroll_info:
            prim = scroll_info.get("primary") or {}
            await on_log(
                "info",
                f"Feed selector={scroll_info.get('matchedSelector')} | scroll container={prim.get('tag', 'none')} ({prim.get('before', 0)}->{prim.get('after', 0)}/{prim.get('max', 0)})",
            )
            logged_scroll_diag = True

        # Dispatch real Playwright mouse wheel events over the feed area to wake virtualized/SDUI listeners.
        with suppress(Exception):
            pt = scroll_info.get("mousePoint") or {"x": 640, "y": 500}
            await page.mouse.move(pt["x"], pt["y"])
            for _ in range(3):
                await page.mouse.wheel(0, 1100)
                await asyncio.sleep(0.25)

        if scroll_info.get("clickedMore"):
            await on_log("info", f"Clicked \"{scroll_info.get('clickedLabel') or 'Show more'}\" to load more posts...")
        elif scroll_info.get("clickedNextPage"):
            await on_log("info", "Clicked pagination Next page button...")

        # Actively wait up to ~4.5s for new DOM cards to appear after scrolling/clicking.
        loaded_new_cards = False
        for _ in range(6):
            if stop_event.is_set():
                break
            await asyncio.sleep(0.75)
            with suppress(Exception):
                current_card_count = await page.evaluate(COUNT_CARDS_JS)
                if current_card_count > cards_before:
                    loaded_new_cards = True
                    break

        if scroll_info.get("clickedMore") or scroll_info.get("clickedNextPage"):
            loaded_new_cards = True

        if new_in_round == 0 and not loaded_new_cards:
            stagnant_rounds += 1
            if scroll_info.get("hasEndMarker"):
                await on_log("info", "LinkedIn indicates all matching posts have been displayed.")
                break
            if stagnant_rounds >= 5:
                await on_log("info", "No new posts loaded after 5 scroll attempts — ending search.")
                break
        else:
            stagnant_rounds = 0

        delay = random.uniform(min_delay, max_delay)
        await on_log("info", f"Scroll {scroll_round}: scanned {checked_count} post(s), kept {emitted_count}/{max_posts}. Waiting {delay:.1f}s...")
        if await _sleep_interruptible(delay, stop_event):
            break

    stopped = stop_event.is_set()
    final_status = "stopped" if stopped else "completed"
    return {
        "status": final_status,
        "checked_count": checked_count,
        "found_count": found_count,
        "total_collected": emitted_count,
    }


# ---------------------------------------------------------------------------
# LinkedIn Jobs Search, Experience Matching & Hiring Team Extraction
# ---------------------------------------------------------------------------

LINKEDIN_JOB_DATE_MAP = {
    "past-24h": "r86400",
    "past-week": "r604800",
    "past-month": "r2592000",
}
LINKEDIN_EXP_LEVEL_MAP = {
    "internship": "1",
    "entry-level": "2",
    "associate": "3",
    "mid-senior": "4",
    "director": "5",
    "executive": "6",
}
LINKEDIN_JOB_TYPE_MAP = {
    "full-time": "F",
    "part-time": "P",
    "contract": "C",
    "temporary": "T",
    "internship": "I",
}
LINKEDIN_WORKPLACE_MAP = {
    "on-site": "1",
    "remote": "2",
    "hybrid": "3",
}


def build_linkedin_jobs_search_url(
    *,
    query: str,
    location: str = "",
    company: str = "",
    date_posted: str = "past-week",
    experience_levels: Optional[list[str]] = None,
    job_types: Optional[list[str]] = None,
    workplace_types: Optional[list[str]] = None,
    easy_apply_only: bool = False,
    under_10_applicants: bool = False,
    sort_by: str = "DD",
    start: int = 0,
) -> str:
    """Build an official LinkedIn Jobs search URL with all selected filters."""
    keywords = query.strip()
    if company.strip() and company.strip().lower() not in keywords.lower():
        keywords = f"{keywords} {company.strip()}"

    params: list[str] = [f"keywords={quote(keywords)}"]
    if location.strip():
        params.append(f"location={quote(location.strip())}")
    if date_posted in LINKEDIN_JOB_DATE_MAP:
        params.append(f"f_TPR={LINKEDIN_JOB_DATE_MAP[date_posted]}")
    exp_codes = [LINKEDIN_EXP_LEVEL_MAP[x] for x in (experience_levels or []) if x in LINKEDIN_EXP_LEVEL_MAP]
    if exp_codes:
        params.append(f"f_E={','.join(exp_codes)}")
    jt_codes = [LINKEDIN_JOB_TYPE_MAP[x] for x in (job_types or []) if x in LINKEDIN_JOB_TYPE_MAP]
    if jt_codes:
        params.append(f"f_JT={','.join(jt_codes)}")
    wt_codes = [LINKEDIN_WORKPLACE_MAP[x] for x in (workplace_types or []) if x in LINKEDIN_WORKPLACE_MAP]
    if wt_codes:
        params.append(f"f_WT={','.join(wt_codes)}")
    if easy_apply_only:
        params.append("f_AL=true")
    if under_10_applicants:
        params.append("f_JIYN=true")
    if sort_by in ("DD", "R"):
        params.append(f"sortBy={sort_by}")
    if start > 0:
        params.append(f"start={start}")

    return f"https://www.linkedin.com/jobs/search/?{'&'.join(params)}"


SCROLL_JOB_LIST_JS = r"""
(stepFraction) => {
  const frac = (typeof stepFraction === 'number' && stepFraction > 0 && stepFraction <= 1) ? stepFraction : 1.0;
  const candidates = new Set();
  for (const sel of [
    '.jobs-search-results-list',
    '.scaffold-layout__list',
    '.scaffold-layout__list-container',
    'div[data-results-list-top-scroll-sentinel]',
    '.jobs-search-results__list',
    'div[role="list"]',
    'main',
    '#workspace',
  ]) {
    for (const el of document.querySelectorAll(sel)) {
      candidates.add(el);
      if (el.parentElement) candidates.add(el.parentElement);
    }
  }
  // Walk up from any job card / currentJobId link / job-card class to find the real SDUI scroll container.
  const seed = document.querySelector(
    'a[href*="currentJobId="], a[href*="/jobs/view/"], li[data-occludable-job-id], div[data-job-id], [data-entity-urn*="jobPosting"], [data-view-name*="job-card"], div[class*="job-card"]'
  );
  if (seed) {
    let cur = seed.parentElement;
    for (let i = 0; cur && i < 14; i += 1) {
      candidates.add(cur);
      cur = cur.parentElement;
    }
  }
  if (document.scrollingElement) candidates.add(document.scrollingElement);

  let mousePoint = { x: 280, y: 500 };
  if (seed) {
    const r = seed.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      mousePoint = {
        x: Math.max(80, Math.min(window.innerWidth - 80, Math.round(r.left + Math.min(r.width / 2, 180)))),
        y: Math.max(150, Math.min(window.innerHeight - 150, Math.round(r.top + 80))),
      };
    }
  }

  for (const el of candidates) {
    if (!el || typeof el.scrollHeight !== 'number' || typeof el.clientHeight !== 'number') continue;
    if (el.scrollHeight <= el.clientHeight + 40) continue;
    const isRoot = el === document.documentElement || el === document.body || el === document.scrollingElement;
    const oy = isRoot ? 'auto' : window.getComputedStyle(el).overflowY;
    if (!isRoot && !['auto', 'scroll', 'overlay'].includes(oy)) continue;
    const targetTop = Math.round((el.scrollHeight - el.clientHeight) * frac);
    el.scrollTop = targetTop;
    el.dispatchEvent(new Event('scroll', { bubbles: false }));
  }

  const items = document.querySelectorAll(
    'li[data-occludable-job-id], div[data-job-id], [data-entity-urn*="jobPosting"], a[href*="currentJobId="], a[href*="/jobs/view/"], [data-view-name*="job-card"]'
  );
  if (frac >= 0.99 && items.length > 0) {
    try {
      items[items.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
    } catch {}
  }
  return { count: items.length, mousePoint };
}
"""


EXTRACT_JOB_CARDS_JS = r"""
() => {
  const cleanLine = (s) => (s || '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const results = [];
  const seen = new Set();
  const matchedSelectors = [];

  const JOB_ID_RE = /^\d{7,12}$/;
  const extractJobIdFromStr = (raw) => {
    if (!raw) return '';
    const s = String(raw).trim();
    if (JOB_ID_RE.test(s)) return s;
    for (const re of [
      /urn:li:(?:fsd_)?jobPosting:(\d{7,12})/i,
      /urn%3Ali%3A(?:fsd_)?jobPosting%3A(\d{7,12})/i,
      /urn\\u003ali\\u003a(?:fsd_)?jobPosting\\u003a(\d{7,12})/i,
      /\/jobs\/view\/(?:[^/"'?#]*-)?(\d{7,12})/,
      /currentJobId=(\d{7,12})/,
      /jobPosting[:_-](\d{7,12})/i,
    ]) {
      const m = s.match(re);
      if (m) return m[1];
    }
    return '';
  };

  const extractJobId = (href, el) => {
    if (el && el.getAttribute) {
      for (const attr of [
        'data-job-id', 'data-occludable-job-id', 'data-entity-urn',
        'data-chameleon-result-urn', 'data-urn', 'componentkey',
        'data-sdui-component', 'data-tracking-id', 'id',
      ]) {
        const id = extractJobIdFromStr(el.getAttribute(attr));
        if (id) return id;
      }
      if (el.querySelector) {
        const child = el.querySelector('[data-job-id], [data-occludable-job-id], [data-entity-urn*="jobPosting"], [data-chameleon-result-urn*="jobPosting"], [componentkey*="jobPosting"], a[href*="/jobs/view/"], a[href*="currentJobId="]');
        if (child) {
          for (const attr of ['data-job-id', 'data-occludable-job-id', 'data-entity-urn', 'data-chameleon-result-urn', 'componentkey', 'href']) {
            const id = extractJobIdFromStr(child.getAttribute(attr));
            if (id) return id;
          }
        }
      }
    }
    return extractJobIdFromStr(href);
  };

  const addCard = (jobId, title, company, location) => {
    if (!jobId || !JOB_ID_RE.test(jobId) || seen.has(jobId)) return;
    seen.add(jobId);
    results.push({
      job_id: jobId,
      title: cleanLine(title).replace(/\s*\(Verified job\)/i, '').trim(),
      company: cleanLine(company),
      location: cleanLine(location),
      url: `https://www.linkedin.com/jobs/view/${jobId}/`,
    });
  };

  const parseGenericCard = (card, jobId) => {
    const titleEl = card.querySelector('.job-card-list__title--link strong, .job-card-list__title--link, .job-card-container__link strong, a[href*="/jobs/view/"], a[href*="currentJobId="], strong');
    const companyEl = card.querySelector('.artdeco-entity-lockup__subtitle, .job-card-container__primary-description, .job-card-container__company-name');
    const locEl = card.querySelector('.artdeco-entity-lockup__caption, .job-card-container__metadata-item');

    let title = titleEl ? cleanLine(titleEl.innerText || titleEl.textContent || '') : '';
    let company = companyEl ? cleanLine(companyEl.innerText || companyEl.textContent || '') : '';
    let location = locEl ? cleanLine(locEl.innerText || locEl.textContent || '') : '';

    if (!title || !company) {
      const lines = (card.innerText || card.textContent || '')
        .split('\n')
        .map((l) => cleanLine(l))
        .filter((l) => l && l.length >= 2 && !/^(selected|promoted|easy apply|viewed|applied|actively reviewing|be an early applicant|dismiss|\d+\s+ago|reposted|\d+\s+connections?|save)$/i.test(l));
      if (!title && lines[0]) title = lines[0];
      if (!company && lines[1] && lines[1] !== title) company = lines[1];
      if (!location && lines[2]) location = lines[2];
    }
    addCard(jobId, title, company, location);
  };

  // Strategy 1: Classic & SDUI job card containers.
  const cardSelectors = [
    'li[data-occludable-job-id]',
    'div.job-card-container[data-job-id]',
    'li.jobs-search-results__list-item',
    'div[data-job-id]',
    '[data-entity-urn*="jobPosting"]',
    '[data-chameleon-result-urn*="jobPosting"]',
    'div[data-view-name*="job-card"]',
    '[componentkey*="jobPosting"]',
  ];
  for (const sel of cardSelectors) {
    const found = Array.from(document.querySelectorAll(sel));
    if (found.length > 0) {
      let added = 0;
      for (const card of found) {
        const link = card.querySelector('a[href*="/jobs/view/"], a[href*="currentJobId="]');
        const jobId = extractJobId(link ? (link.getAttribute('href') || '') : '', card);
        if (jobId && !seen.has(jobId)) {
          parseGenericCard(card, jobId);
          added += 1;
        }
      }
      if (added > 0) matchedSelectors.push(`${sel}(${added})`);
    }
  }

  // Strategy 2: SDUI links carrying currentJobId=<id> or /jobs/view/<id>.
  const links = Array.from(document.querySelectorAll('a[href*="currentJobId="], a[href*="/jobs/view/"]'));
  if (links.length > 0) {
    let added = 0;
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const jobId = extractJobId(href, a.parentElement);
      if (!jobId || seen.has(jobId)) continue;
      let card = a;
      for (let step = 0; step < 5 && card.parentElement; step += 1) {
        const p = card.parentElement;
        if (['MAIN', 'BODY', 'HTML', 'UL', 'OL'].includes(p.tagName)) break;
        const distinctIds = new Set(
          Array.from(p.querySelectorAll('a[href*="currentJobId="], a[href*="/jobs/view/"]'))
            .map((el) => extractJobId(el.getAttribute('href') || '', null))
            .filter(Boolean)
        );
        if (distinctIds.size > 1) break;
        card = p;
      }
      parseGenericCard(card, jobId);
      added += 1;
    }
    if (added > 0) matchedSelectors.push(`links(${added})`);
  }

  // Strategy 3: Full-document HTML + <script>/<code> JSON hydration scan (handles escaped URNs).
  if (results.length < 5) {
    const blobs = [(document.querySelector('main') || document.body).innerHTML || ''];
    for (const node of document.querySelectorAll('script, code')) {
      const txt = node.textContent || '';
      if (txt.includes('jobPosting') || txt.includes('jobPostingId') || txt.includes('currentJobId')) {
        blobs.push(txt);
      }
    }
    const htmlMatches = new Set();
    const patterns = [
      /urn:li:(?:fsd_)?jobPosting:(\d{7,12})/gi,
      /urn%3Ali%3A(?:fsd_)?jobPosting%3A(\d{7,12})/gi,
      /urn\\u003ali\\u003a(?:fsd_)?jobPosting\\u003a(\d{7,12})/gi,
      /currentJobId=(\d{7,12})/gi,
      /\/jobs\/view\/(?:[^/"'?#\\]*-)?(\d{7,12})/gi,
      /"jobPostingId"\s*:\s*"?(\d{7,12})"?/gi,
      /"jobId"\s*:\s*"?(\d{7,12})"?/gi,
      /jobPosting[:_-](\d{7,12})/gi,
    ];
    for (const blob of blobs) {
      for (const re of patterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(blob)) !== null) {
          htmlMatches.add(m[1]);
        }
      }
    }
    let added = 0;
    for (const id of htmlMatches) {
      if (!seen.has(id)) {
        addCard(id, '', '', '');
        added += 1;
      }
    }
    if (added > 0) matchedSelectors.push(`hydration-regex(${added})`);
  }

  const pageText = cleanLine((document.querySelector('main') || document.body).innerText || '');
  const noResults = /no matching jobs found|0 results/i.test(pageText) && results.length === 0;
  return {
    jobs: results,
    noResults,
    matchedSelector: matchedSelectors.length ? matchedSelectors.join('+') : 'none',
  };
}
"""


EXPAND_JOB_DESC_JS = r"""
() => {
  let clicked = 0;
  const buttons = document.querySelectorAll('button, [role="button"]');
  for (const btn of buttons) {
    if (btn.closest('header, nav, footer')) continue;
    const style = window.getComputedStyle(btn);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const label = (btn.innerText || btn.textContent || '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    const expanded = btn.getAttribute('aria-expanded');
    if (
      btn.classList.contains('jobs-description__footer-button') ||
      aria.includes('click to see more description') ||
      ((/^(show|see)\s+more$/i.test(label) || /^…?\s*more$/i.test(label)) && expanded !== 'true')
    ) {
      try {
        btn.click();
        clicked += 1;
      } catch {}
    }
  }
  return clicked > 0;
}
"""


EXTRACT_JOB_DETAIL_JS = r"""
() => {
  const cleanText = (s) => (s || '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const cleanLine = (s) => (s || '').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const firstText = (selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const t = el ? cleanLine(el.innerText || el.textContent || '') : '';
      if (t) return t;
    }
    return '';
  };

  // JSON-LD JobPosting metadata when available.
  let ld = null;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent || '');
      const items = Array.isArray(data) ? data : [data];
      const match = items.find((item) => item && String(item['@type'] || '').toLowerCase() === 'jobposting');
      if (match) { ld = match; break; }
    } catch {}
  }

  // Document title fallback: "Data Engineer | Wipro | LinkedIn"
  const docParts = (document.title || '').split('|').map((p) => cleanLine(p)).filter(Boolean);
  const titleFromDoc = docParts.length >= 2 && /linkedin/i.test(docParts[docParts.length - 1]) ? docParts[0] : '';
  const companyFromDoc = docParts.length >= 3 && /linkedin/i.test(docParts[docParts.length - 1]) ? docParts[1] : '';

  const title = firstText([
    '.job-details-jobs-unified-top-card__job-title h1',
    '.job-details-jobs-unified-top-card__job-title',
    '.jobs-unified-top-card__job-title',
    'h1.t-24',
    'main h1',
    'h1',
  ]) || (ld && typeof ld.title === 'string' ? cleanLine(ld.title) : '') || titleFromDoc;

  let companyEl = document.querySelector(
    '.job-details-jobs-unified-top-card__company-name a, .job-details-jobs-unified-top-card__company-name, .jobs-unified-top-card__company-name a, a.topcard__org-name-link'
  );
  // SDUI fallback: first visible /company/ link inside main with real text.
  if (!companyEl) {
    const main = document.querySelector('main') || document.body;
    const compLinks = Array.from(main.querySelectorAll('a[href*="/company/"]')).filter((a) => {
      if (a.closest('header, nav, footer, aside')) return false;
      const t = cleanLine(a.innerText || a.textContent || '');
      return t.length >= 2 && t.length <= 80 && !/^follow$/i.test(t);
    });
    if (compLinks.length > 0) companyEl = compLinks[0];
  }
  const company = (companyEl ? cleanLine(companyEl.innerText || companyEl.textContent || '') : '')
    || (ld && ld.hiringOrganization && typeof ld.hiringOrganization.name === 'string' ? cleanLine(ld.hiringOrganization.name) : '')
    || companyFromDoc;
  let companyUrl = '';
  if (companyEl && companyEl.getAttribute) {
    const href = companyEl.getAttribute('href') || '';
    if (href && href.includes('/company/')) {
      try {
        const u = new URL(href, 'https://www.linkedin.com');
        companyUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
      } catch {}
    }
  }

  const metaContainerText = firstText([
    '.job-details-jobs-unified-top-card__primary-description-container',
    '.job-details-jobs-unified-top-card__primary-description',
    '.job-details-jobs-unified-top-card__tertiary-description-container',
    '.jobs-unified-top-card__primary-description',
  ]);
  const mainFullText = cleanText((document.querySelector('main') || document.body).innerText || '');
  const headerSlice = mainFullText.slice(0, 900);
  const metaParts = (metaContainerText || headerSlice.split('\n').find((l) => l.includes('·')) || '')
    .split('·')
    .map((s) => s.trim())
    .filter(Boolean);
  const location = metaParts[0] || firstText([
    '.topcard__flavor--bullet',
    '.job-details-jobs-unified-top-card__bullet',
  ]);
  const postedText = metaParts.find((p) => /\b(ago|hour|day|week|month|today|yesterday|reposted)\b/i.test(p))
    || (headerSlice.match(/\b(?:reposted\s+)?\d+\s+(?:minute|hour|day|week|month)s?\s+ago\b/i)?.[0] || '');
  const applicantText = metaParts.find((p) => /\b(applicant|clicked apply|people clicked|be among)\b/i.test(p))
    || (headerSlice.match(/\b(?:over\s+)?\d+\s+(?:applicants?|people clicked apply)\b/i)?.[0] || '');

  // Workplace & employment type pills near the top card.
  const pillTexts = Array.from(
    document.querySelectorAll(
      '.job-details-preferences-and-skills__pill, .job-details-jobs-unified-top-card__job-insight span, .job-details-jobs-unified-top-card__job-insight-view-model-secondary, .job-details-jobs-unified-top-card__workplace-type'
    )
  )
    .map((el) => cleanLine(el.innerText || el.textContent || ''))
    .filter((t) => t && t.length <= 60);
  const insightsJoined = [metaContainerText, ...pillTexts, headerSlice].join(' | ');

  let workplaceType = 'Unknown';
  if (/\bremote\b/i.test(insightsJoined)) workplaceType = 'Remote';
  else if (/\bhybrid\b/i.test(insightsJoined)) workplaceType = 'Hybrid';
  else if (/\bon[- ]site\b/i.test(insightsJoined)) workplaceType = 'On-site';

  let employmentType = '';
  const empMatch = insightsJoined.match(/\b(full[- ]time|part[- ]time|contract|temporary|internship|volunteer)\b/i);
  if (empMatch) employmentType = empMatch[1];

  // Description — multi-tier (classic -> SDUI attributes -> heading anchor -> main text slice).
  let descEl = document.querySelector(
    '#job-details, .jobs-description__content, .jobs-box__html-content, .jobs-description-content__text, .description__text, [data-testid="expandable-text-box"], [data-view-name="job-description"]'
  );
  let description = descEl ? cleanText(descEl.innerText || descEl.textContent || '') : '';

  if (description.length < 80) {
    // Heading-based SDUI fallback: locate "About the job" / "Job description" and walk up to its section container.
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, span, div')).filter((el) => {
      if (el.children.length > 2) return false;
      const t = cleanLine(el.innerText || el.textContent || '');
      return /^(about the job|job description|description|role overview)\s*:?$/i.test(t);
    });
    for (const h of headings) {
      let cur = h.parentElement;
      for (let step = 0; cur && step < 5; step += 1) {
        if (['MAIN', 'BODY', 'HTML'].includes(cur.tagName)) break;
        const txt = cleanText(cur.innerText || cur.textContent || '');
        if (txt.length >= 120 && txt.length < 25000 && !/\bmore jobs\b/i.test(txt.slice(0, 80))) {
          description = txt;
          descEl = cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (description.length >= 120) break;
    }
  }

  // Ultimate fallback: slice main.innerText starting at "About the job" / "Job description".
  if (description.length < 80 && mainFullText.length >= 120) {
    const startMatch = mainFullText.search(/\b(?:about the job|job description)\b/i);
    if (startMatch >= 0) {
      const tail = mainFullText.slice(startMatch);
      const endMatch = tail.search(/\n\s*(?:about the company|more jobs|similar jobs|people also viewed|set alert for similar jobs|interested in working with us)\b/i);
      description = (endMatch > 80 ? tail.slice(0, endMatch) : tail.slice(0, 12000)).trim();
    } else if (ld && typeof ld.description === 'string') {
      const tmp = document.createElement('div');
      tmp.innerHTML = ld.description;
      description = cleanText(tmp.innerText || tmp.textContent || '');
    } else {
      description = mainFullText.slice(0, 12000);
    }
  }

  // Easy Apply vs external direct Apply URL
  let isEasyApply = false;
  let applyUrl = '';
  const applyButtons = Array.from(
    document.querySelectorAll(
      'button.jobs-apply-button, a.jobs-apply-button, a[data-tracking-control-name*="apply"], button[aria-label*="Apply"], a[aria-label*="Apply"]'
    )
  );
  for (const el of applyButtons) {
    if (el.closest('header, nav, footer')) continue;
    const label = cleanLine(el.innerText || el.textContent || '');
    const aria = cleanLine(el.getAttribute('aria-label') || '');
    if (/easy\s+apply/i.test(label) || /easy\s+apply/i.test(aria)) {
      isEasyApply = true;
    }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (href && !href.includes('/jobs/view/') && !href.startsWith('#')) {
        try {
          applyUrl = new URL(href, 'https://www.linkedin.com').toString();
          break;
        } catch {}
      }
    }
  }
  if (!applyUrl && ld && typeof ld.directApply === 'boolean' && ld.directApply === false && typeof ld.url === 'string') {
    if (!ld.url.includes('linkedin.com/jobs/view/')) applyUrl = ld.url;
  }

  // Collect external links & mailtos inside description as fallback for direct apply link / emails.
  const descLinks = [];
  const mailtos = [];
  const linkScope = descEl || document.querySelector('main') || document.body;
  for (const a of linkScope.querySelectorAll('a[href]')) {
    if (a.closest('header, nav, footer')) continue;
    const href = a.getAttribute('href') || '';
    if (!href) continue;
    if (href.toLowerCase().startsWith('mailto:')) mailtos.push(href);
    else if (descEl) {
      try { descLinks.push(new URL(href, 'https://www.linkedin.com').toString()); } catch {}
    }
  }

  // Hiring team extraction ("Meet the hiring team" / job poster card)
  const hiringTeam = [];
  const seenProfiles = new Set();
  const addMember = (nameRaw, titleRaw, hrefRaw) => {
    const name = cleanLine(nameRaw).replace(/\s*[•·]\s*(?:1st|2nd|3rd\+?).*$/i, '').replace(/\s*Verified.*$/i, '').trim();
    if (!name || name.length < 2 || /linkedin member|view profile|message|connect/i.test(name)) return;
    let profileUrl = '';
    if (hrefRaw && hrefRaw.includes('/in/')) {
      try {
        const u = new URL(hrefRaw, 'https://www.linkedin.com');
        const m = u.pathname.match(/^\/in\/([^/?#]+)/);
        if (m) profileUrl = `https://www.linkedin.com/in/${m[1]}`;
      } catch {}
    }
    const key = profileUrl || name.toLowerCase();
    if (seenProfiles.has(key)) return;
    seenProfiles.add(key);
    hiringTeam.push({
      name,
      title: cleanLine(titleRaw).slice(0, 140),
      linkedin_url: profileUrl || null,
    });
  };

  for (const card of document.querySelectorAll('.hirer-card__hirer-information, .job-details-people-who-can-help__section--two-pane, .jobs-poster__name-link')) {
    const link = card.matches('a[href*="/in/"]') ? card : card.querySelector('a[href*="/in/"]');
    const nameEl = card.querySelector('.jobs-poster__name, .hirer-card__hirer-information a strong, strong');
    const titleEl = card.querySelector('.linked-area .text-body-small, .hirer-card__hirer-information .t-14, .t-12');
    if (link || nameEl) {
      addMember(
        nameEl ? nameEl.innerText : (link ? link.innerText : ''),
        titleEl ? titleEl.innerText : 'Hiring Team',
        link ? link.getAttribute('href') : '',
      );
    }
  }

  if (hiringTeam.length === 0) {
    const headings = Array.from(document.querySelectorAll('h2, h3, h4, span, p')).filter((el) => {
      if (el.children.length > 2) return false;
      const t = cleanLine(el.innerText || el.textContent || '');
      return /^(meet the hiring team|job poster|hiring manager|recruiter|people you can reach out to)$/i.test(t);
    });
    for (const h of headings) {
      let container = h.parentElement;
      for (let step = 0; container && step < 5; step += 1) {
        const links = Array.from(container.querySelectorAll('a[href*="/in/"]'));
        if (links.length > 0) {
          for (const a of links.slice(0, 4)) {
            const textLines = cleanText(a.closest('div')?.innerText || a.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
            addMember(
              cleanLine(a.innerText || textLines[0] || ''),
              textLines.find((l) => l !== cleanLine(a.innerText) && !/^(1st|2nd|3rd|message|connect)/i.test(l)) || 'Hiring Team',
              a.getAttribute('href') || '',
            );
          }
          break;
        }
        container = container.parentElement;
      }
    }
  }

  return {
    title,
    company,
    company_url: companyUrl || null,
    location,
    workplace_type: workplaceType,
    employment_type: employmentType,
    posted_text: postedText,
    applicant_count_text: applicantText,
    description: description.slice(0, 12000),
    is_easy_apply: isEasyApply,
    apply_url: applyUrl || null,
    desc_links: descLinks,
    mailto_hrefs: mailtos,
    hiring_team: hiringTeam,
  };
}
"""


async def run_linkedin_job_scrape(
    *,
    browser_manager: BrowserManager,
    query: str,
    max_jobs: int,
    location: str,
    company: str,
    date_posted: str,
    experience_levels: list[str],
    job_types: list[str],
    workplace_types: list[str],
    easy_apply_only: bool,
    under_10_applicants: bool,
    sort_by: str,
    candidate_years: float,
    candidate_skills: list[str],
    resume_text: str,
    experience_filter_mode: str,
    strict_title_match: bool = True,
    small_orgs_priority: bool = True,
    small_orgs_only: bool = False,
    min_match_score: int,
    min_delay: float,
    max_delay: float,
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: Callable[[str, str], Awaitable[None]],
    on_progress: Callable[[int, int, int, int, str], Awaitable[None]],
    on_job_result: Callable[[MatchedJobResult], Awaitable[None]],
    on_login_required: Callable[[str], Awaitable[None]],
) -> dict[str, Any]:
    """
    Scan LinkedIn Jobs using full LinkedIn search filters, inspect each job posting,
    match against candidate experience & technical skills, prioritize small-scale orgs,
    extract direct apply links and hiring team LinkedIn profiles, and stream ranked results live.
    """
    from fresh_jobs_scraper import classify_org_size

    checked_count = 0
    matched_count = 0
    with_team_count = 0
    collected_cards: list[dict[str, str]] = []
    seen_job_ids: set[str] = set()
    network_job_ids: dict[str, dict[str, str]] = {}
    network_tasks: list[asyncio.Task[None]] = []

    # Scan extra candidates when filtering strictly by title/experience/score/org-size so we reach max_jobs matches.
    candidate_pool_limit = (
        max_jobs
        if experience_filter_mode == "all" and min_match_score == 0 and not strict_title_match and not small_orgs_only
        else min(max(max_jobs * 5, 45), 140)
    )

    _NET_JOB_ID_PATTERNS = (
        re.compile(r"urn:li:(?:fsd_)?jobPosting:(\d{7,12})", re.IGNORECASE),
        re.compile(r"urn%3Ali%3A(?:fsd_)?jobPosting%3A(\d{7,12})", re.IGNORECASE),
        re.compile(r"urn\\u003ali\\u003a(?:fsd_)?jobPosting\\u003a(\d{7,12})", re.IGNORECASE),
        re.compile(r'"jobPostingId"\s*:\s*"?(\d{7,12})"?', re.IGNORECASE),
        re.compile(r"/jobs/view/(?:[^/\"'?#\\]*-)?(\d{7,12})", re.IGNORECASE),
        re.compile(r"currentJobId=(\d{7,12})", re.IGNORECASE),
    )

    async def _harvest_response(resp: Any) -> None:
        try:
            url_low = (resp.url or "").lower()
            if "linkedin.com" not in url_low:
                return
            if not any(k in url_low for k in ("voyager", "graphql", "jobcard", "jobs/search", "flagship", "sdui", "rsc")):
                return
            ct = (resp.headers.get("content-type") or "").lower()
            if not any(t in ct for t in ("json", "text", "octet-stream", "x-component")):
                return
            body = await resp.text()
            if not body or ("jobPosting" not in body and "jobPostingId" not in body and "currentJobId" not in body):
                return
            for pat in _NET_JOB_ID_PATTERNS:
                for m in pat.finditer(body):
                    jid = m.group(1)
                    if jid not in network_job_ids:
                        network_job_ids[jid] = {
                            "job_id": jid,
                            "title": "",
                            "company": "",
                            "location": "",
                            "url": f"https://www.linkedin.com/jobs/view/{jid}/",
                        }
        except Exception:
            pass

    def _on_response(resp: Any) -> None:
        try:
            if not stop_event.is_set():
                network_tasks.append(asyncio.create_task(_harvest_response(resp)))
        except Exception:
            pass

    async def wait_for_manual_login(page_ref: Page, target_url: str, reason: str) -> Optional[Page]:
        browser_manager.mark_auth_state(False, reason)
        resume_event.clear()
        await on_login_required(reason)
        await on_log("auth", f"Paused: {reason} Complete login in the browser window, then click 'I've Logged In — Resume'.")
        with suppress(Exception):
            await page_ref.bring_to_front()
        while not resume_event.is_set() and not stop_event.is_set():
            await asyncio.sleep(0.35)
        if stop_event.is_set():
            return None
        resume_event.clear()
        await on_log("info", "Resuming job scanner — checking LinkedIn session...")
        new_page = await browser_manager.get_primary_page()
        with suppress(Exception):
            await new_page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
        await asyncio.sleep(1.5)
        return new_page

    async def safe_nav(page_ref: Page, url: str, timeout_ms: int = 30000) -> tuple[Optional[Page], bool]:
        cur = page_ref
        for attempt in range(4):
            if stop_event.is_set():
                return cur, False
            try:
                await cur.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            except Exception as exc:
                err_text = str(exc)
                if "Target page, context or browser has been closed" in err_text or cur.is_closed():
                    await on_log("warn", "Browser tab closed — reopening persistent LinkedIn window...")
                    cur = await browser_manager.get_primary_page()
                    await cur.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                else:
                    raise
            await asyncio.sleep(1.3)
            if not await is_auth_wall(cur):
                live_auth = await browser_manager.refresh_live_auth_state()
                if live_auth is True:
                    browser_manager.mark_auth_state(True, "Authenticated LinkedIn session verified.")
                return cur, True
            reason = (
                "LinkedIn verification/checkpoint detected."
                if "/checkpoint" in (cur.url or "").lower() or "/challenge" in (cur.url or "").lower()
                else "LinkedIn login required."
            )
            if attempt == 3:
                await on_log("error", "Auth wall persisted after multiple attempts. Stopping job scan safely.")
                return cur, False
            resumed = await wait_for_manual_login(cur, url, reason)
            if resumed is None:
                return cur, False
            cur = resumed
        return cur, False

    await on_log(
        "info",
        f"Starting Job Scanner for \"{query}\" in \"{location or 'Anywhere'}\" (target={max_jobs}, exp={candidate_years}y, mode={experience_filter_mode}, small_org_priority={small_orgs_priority}, small_only={small_orgs_only})",
    )
    page = await browser_manager.get_primary_page()

    # Phase 1: Collect unique LinkedIn job posting IDs via live response capture + incremental SDUI scroll.
    company_filter_lower = company.strip().lower()
    page.on("response", _on_response)
    try:
        for page_idx in range(10):  # Up to 250 search results (25/page)
            if stop_event.is_set() or len(collected_cards) >= candidate_pool_limit:
                break
            start_offset = page_idx * 25
            search_url = build_linkedin_jobs_search_url(
                query=query,
                location=location,
                company=company,
                date_posted=date_posted,
                experience_levels=experience_levels,
                job_types=job_types,
                workplace_types=workplace_types,
                easy_apply_only=easy_apply_only,
                under_10_applicants=under_10_applicants,
                sort_by=sort_by,
                start=start_offset,
            )
            await on_log("info", f"Scanning LinkedIn Jobs page {page_idx + 1} (offset {start_offset})...")
            await on_progress(checked_count, with_team_count, len(collected_cards), max_jobs, "searching_jobs")

            network_job_ids.clear()
            try:
                page, ok = await safe_nav(page, search_url, timeout_ms=30000)
            except Exception as exc:
                await on_log("error", f"Failed loading jobs search page {page_idx + 1}: {exc}")
                break
            if not ok or stop_event.is_set():
                break

            with suppress(Exception):
                await page.wait_for_selector(
                    'li[data-occludable-job-id], div[data-job-id], [data-entity-urn*="jobPosting"], a[href*="currentJobId="], a[href*="/jobs/view/"], [data-view-name*="job-card"]',
                    timeout=12000,
                )

            # Progressive incremental scroll (avoids skipping virtualized SDUI middle cards) + harvest after each step.
            page_card_map: dict[str, dict[str, str]] = {}
            selectors_seen: set[str] = set()
            no_results = False
            for frac in (0.15, 0.35, 0.55, 0.78, 1.0, 1.0):
                if stop_event.is_set():
                    break
                scroll_res = None
                with suppress(Exception):
                    scroll_res = await page.evaluate(SCROLL_JOB_LIST_JS, frac)
                if isinstance(scroll_res, dict) and scroll_res.get("mousePoint"):
                    with suppress(Exception):
                        pt = scroll_res["mousePoint"]
                        await page.mouse.move(pt["x"], pt["y"])
                        await page.mouse.wheel(0, 650)
                await asyncio.sleep(0.65)
                try:
                    ext = await page.evaluate(EXTRACT_JOB_CARDS_JS)
                    if ext.get("noResults"):
                        no_results = True
                    sel = ext.get("matchedSelector", "")
                    if sel and sel != "none":
                        selectors_seen.add(sel)
                    for c in ext.get("jobs", []) or []:
                        jid = (c.get("job_id") or "").strip()
                        if not jid:
                            continue
                        prev = page_card_map.get(jid)
                        if not prev or (not prev.get("title") and c.get("title")):
                            page_card_map[jid] = c
                except Exception:
                    pass

            # Flush any in-flight passive response harvesting tasks and merge network IDs!
            if network_tasks:
                pending = list(network_tasks)
                network_tasks.clear()
                with suppress(Exception):
                    await asyncio.wait_for(asyncio.gather(*pending, return_exceptions=True), timeout=4.0)

            net_added = 0
            for jid, ncard in network_job_ids.items():
                if jid not in page_card_map:
                    page_card_map[jid] = ncard
                    net_added += 1

            cards = list(page_card_map.values())
            selector_used = "+".join(sorted(selectors_seen)) if selectors_seen else "none"
            if net_added > 0:
                selector_used = f"{selector_used}+net({net_added})" if selector_used != "none" else f"net({net_added})"

            new_on_page = 0
            skipped_enterprise = 0
            for card in cards:
                if len(collected_cards) >= candidate_pool_limit:
                    break
                jid = (card.get("job_id") or "").strip()
                if not jid or jid in seen_job_ids:
                    continue
                card_title = (card.get("title") or "").strip()
                card_company = (card.get("company") or "").strip()
                if strict_title_match and card_title and not title_matches_query(card_title, query):
                    continue
                if company_filter_lower and card_company and company_filter_lower not in card_company.lower():
                    continue
                card_org_size, _ = classify_org_size(card_company, "", "jsearch") if card_company else ("unknown", "")
                if small_orgs_only and card_org_size == "enterprise":
                    skipped_enterprise += 1
                    continue
                seen_job_ids.add(jid)
                collected_cards.append(
                    {
                        "job_id": jid,
                        "title": card_title,
                        "company": card_company,
                        "org_size": card_org_size,
                        "location": (card.get("location") or "").strip(),
                        "url": f"https://www.linkedin.com/jobs/view/{jid}/",
                    }
                )
                new_on_page += 1

            extra = f", skipped {skipped_enterprise} MNC" if skipped_enterprise else ""
            await on_log(
                "info",
                f"Jobs page {page_idx + 1} ({selector_used}): found {len(cards)} card(s), queued {new_on_page} new{extra} ({len(collected_cards)}/{candidate_pool_limit} candidate pool).",
            )
            if no_results or len(cards) == 0:
                break
            if len(collected_cards) >= candidate_pool_limit:
                break
            if new_on_page == 0 and page_idx >= 3:
                break
            if await _sleep_interruptible(random.uniform(min(2.0, min_delay), min(4.0, max_delay)), stop_event):
                break
    finally:
        with suppress(Exception):
            page.remove_listener("response", _on_response)

    # Prioritize small-scale / startup / unknown organizations BEFORE large MNCs in Phase 2!
    if small_orgs_priority and collected_cards:
        def _org_rank(c: dict[str, str]) -> int:
            sz = c.get("org_size", "unknown")
            if sz in ("small-scale", "startup"):
                return 0
            if sz == "unknown":
                return 1
            if sz == "mid-size":
                return 2
            return 3
        collected_cards.sort(key=_org_rank)
        await on_log("info", f"Ordered {len(collected_cards)} candidate job(s) with small-scale / startup organizations FIRST.")

    if not collected_cards and not stop_event.is_set():
        await on_log("warn", "No LinkedIn job postings were found for these filters. Try broadening location or date posted.")

    # Phase 2: Visit each job page, verify details, extract hiring team + direct apply link, and score against profile.
    total_candidates = len(collected_cards)
    for idx, card in enumerate(collected_cards, start=1):
        if stop_event.is_set() or matched_count >= max_jobs:
            break

        job_url = card["url"]
        jid = card["job_id"]
        await on_progress(checked_count, with_team_count, matched_count, max_jobs, "analyzing_jobs")
        await on_log("info", f"Analyzing ({idx}/{total_candidates}): {card['title'] or jid} — {card['company'] or 'LinkedIn Job'}")

        try:
            page, ok = await safe_nav(page, job_url, timeout_ms=30000)
            if not ok or stop_event.is_set():
                break

            with suppress(Exception):
                await page.wait_for_selector(
                    '#job-details, .jobs-description__content, .job-details-jobs-unified-top-card__job-title, h1',
                    timeout=10000,
                )
            with suppress(Exception):
                if await page.evaluate(EXPAND_JOB_DESC_JS):
                    await asyncio.sleep(0.45)

            detail = await page.evaluate(EXTRACT_JOB_DETAIL_JS)
        except Exception as exc:
            err_msg = str(exc)
            if "Target page, context or browser has been closed" in err_msg:
                await on_log("warn", "Browser closed — stopping job scan safely.")
                stop_event.set()
                break
            await on_log("warn", f"[SKIP] Could not read job {jid}: {err_msg[:140]}")
            checked_count += 1
            continue

        title = (detail.get("title") or card["title"] or "Untitled Role").strip()
        company_name = (detail.get("company") or card["company"] or "").strip()
        if strict_title_match and not title_matches_query(title, query):
            checked_count += 1
            await on_log("skip", f"[FILTERED] {title} @ {company_name} — title does not match '{query}'")
            continue
        if company_filter_lower and company_name and company_filter_lower not in company_name.lower():
            checked_count += 1
            await on_log("skip", f"[SKIP] {title} — company '{company_name}' does not match filter")
            continue

        description = (detail.get("description") or "").strip()
        job_location = (detail.get("location") or card["location"] or "").strip()
        workplace_type = (detail.get("workplace_type") or "Unknown").strip()
        employment_type = (detail.get("employment_type") or "").strip()
        posted_text = (detail.get("posted_text") or "").strip()
        applicant_count_text = (detail.get("applicant_count_text") or "").strip()
        is_easy_apply = bool(detail.get("is_easy_apply"))

        # Resolve direct external apply link (or fallback to description ATS link, else Easy Apply URL).
        apply_url = unwrap_linkedin_url(detail.get("apply_url") or "")
        if not apply_url:
            desc_best_apply, _ = extract_post_links(detail.get("desc_links") or [], description)
            if desc_best_apply and "linkedin.com/jobs/view/" not in desc_best_apply:
                apply_url = desc_best_apply

        emails = extract_post_emails(description, detail.get("mailto_hrefs") or [])

        # Hiring team profiles
        hiring_team: list[HiringTeamMember] = []
        for m in detail.get("hiring_team") or []:
            if isinstance(m, dict) and m.get("name"):
                hiring_team.append(
                    HiringTeamMember(
                        name=str(m.get("name")).strip(),
                        title=str(m.get("title") or "Hiring Team").strip(),
                        linkedin_url=m.get("linkedin_url") or None,
                    )
                )
        primary_member = hiring_team[0] if hiring_team else None

        # Classify org size (small-scale / startup vs mid-size / enterprise) on full job details!
        org_size, org_size_reason = classify_org_size(company_name, description, "jsearch")
        if small_orgs_only and org_size in ("enterprise", "mid-size"):
            checked_count += 1
            await on_log("skip", f"[FILTERED] {title} @ {company_name} — org size '{org_size}' ({org_size_reason})")
            continue

        # Match & rank against candidate experience + skills.
        match = score_job_against_profile(
            title=title,
            description=description,
            query=query,
            candidate_years=candidate_years,
            candidate_skills=candidate_skills,
            resume_text=resume_text,
        )
        checked_count += 1

        exp_fit = match["experience_fit"]
        score = match["match_score"]
        if small_orgs_priority and org_size in ("small-scale", "startup"):
            score = min(100, score + 8)
        if experience_filter_mode == "exclude-over" and exp_fit in ("too-senior", "stretch"):
            await on_log("skip", f"[FILTERED] {title} @ {company_name} — requires {match['experience_required']} (above your {candidate_years}y) [desc={len(description)}ch]")
            continue
        if experience_filter_mode == "strict-range" and exp_fit != "good":
            await on_log("skip", f"[FILTERED] {title} @ {company_name} — exp fit '{exp_fit}' ({match['experience_required'] or 'unspecified'}) [desc={len(description)}ch]")
            continue
        if score < min_match_score:
            await on_log("skip", f"[FILTERED] {title} @ {company_name} — match {score}% < min {min_match_score}%")
            continue

        has_contact = bool(primary_member and (primary_member.linkedin_url or primary_member.name) or emails)
        if has_contact:
            with_team_count += 1

        result = MatchedJobResult(
            job_key=jid,
            linkedin_job_id=jid,
            title=title,
            company=company_name,
            company_url=detail.get("company_url") or None,
            org_size=org_size,
            org_size_reason=org_size_reason,
            location=job_location,
            workplace_type=workplace_type,
            employment_type=employment_type,
            posted_text=posted_text,
            experience_required=match["experience_required"],
            experience_min=match["experience_min"],
            experience_max=match["experience_max"],
            experience_fit=exp_fit,
            required_skills=match["required_skills"],
            matching_skills=match["matching_skills"],
            missing_skills=match["missing_skills"],
            skill_match_pct=match["skill_match_pct"],
            experience_match_pct=match["experience_match_pct"],
            match_score=score,
            description=description,
            linkedin_job_url=job_url,
            apply_url=apply_url or (job_url if is_easy_apply else None),
            is_easy_apply=is_easy_apply,
            hiring_manager_name=primary_member.name if primary_member else None,
            hiring_manager_title=primary_member.title if primary_member else None,
            hiring_manager_url=primary_member.linkedin_url if primary_member else None,
            hiring_team=hiring_team,
            emails=emails,
            applicant_count_text=applicant_count_text,
            has_contact_info=has_contact,
            checked_at=utc_now_iso(),
        )
        matched_count += 1
        await on_job_result(result)

        parts = [f"Match {score}%", f"desc={len(description)}ch"]
        if match["experience_required"]:
            parts.append(f"Exp: {match['experience_required']}")
        if primary_member:
            parts.append(f"HM: {primary_member.name}")
        if apply_url:
            parts.append("Direct Apply")
        elif is_easy_apply:
            parts.append("Easy Apply")
        await on_log("success", f"[MATCH {matched_count}/{max_jobs}] {title} @ {company_name} — {' | '.join(parts)}")
        await on_progress(checked_count, with_team_count, matched_count, max_jobs, "analyzing_jobs")

        if matched_count < max_jobs and idx < total_candidates and not stop_event.is_set():
            delay = random.uniform(min_delay, max_delay)
            await on_log("info", f"Waiting {delay:.1f}s before next job...")
            if await _sleep_interruptible(delay, stop_event):
                break

    stopped = stop_event.is_set()
    return {
        "status": "stopped" if stopped else "completed",
        "checked_count": checked_count,
        "found_count": with_team_count,
        "total_collected": matched_count,
    }
