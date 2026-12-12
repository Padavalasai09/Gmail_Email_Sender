function textFrom(selectors) {
  for (const selector of selectors) {
    const element = document.querySelector(selector);
    const text = element?.textContent?.replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return "";
}

function findJobPostingData(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = findJobPostingData(item);
      if (match) return match;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;

  const type = value["@type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((item) => typeof item === "string" && item.toLowerCase() === "jobposting")) {
    return value;
  }
  for (const child of Object.values(value)) {
    const match = findJobPostingData(child);
    if (match) return match;
  }
  return null;
}

function getStructuredJobPosting() {
  for (const script of document.querySelectorAll("script[type='application/ld+json']")) {
    try {
      const match = findJobPostingData(JSON.parse(script.textContent || ""));
      if (match) return match;
    } catch {}
  }
  return null;
}

function isJobPortalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  const portalHosts = [
    "linkedin.com",
    "naukri.com",
    "indeed.com",
    "wellfound.com",
    "glassdoor.com",
    "ziprecruiter.com",
    "monster.com",
    "dice.com",
    "careerbuilder.com",
    "simplyhired.com",
    "greenhouse.io",
    "lever.co",
    "ashbyhq.com",
    "workday.com",
    "myworkdayjobs.com",
    "smartrecruiters.com",
    "workable.com",
    "icims.com",
    "taleo.net",
    "bamboohr.com",
  ];
  return portalHosts.some((portalHost) => host === portalHost || host.endsWith(`.${portalHost}`))
    || host.includes("career")
    || host.split(".").some((label) => /^jobs?$/.test(label));
}

function getOfficialWebsite(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim(), window.location.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    const hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    if (isJobPortalHost(hostname)) return "";
    return url.origin;
  } catch {
    return "";
  }
}

function getCompanyWebsite(company) {
  const posting = getStructuredJobPosting();
  const hiringOrganization = posting?.hiringOrganization;
  const structuredCandidates = [];
  if (hiringOrganization && typeof hiringOrganization === "object") {
    structuredCandidates.push(hiringOrganization.url);
    if (Array.isArray(hiringOrganization.sameAs)) structuredCandidates.push(...hiringOrganization.sameAs);
    else structuredCandidates.push(hiringOrganization.sameAs);
  }

  const relatedContainers = document.querySelectorAll(
    "[class*='company'], [class*='top-card'], [class*='topcard'], [class*='employer']",
  );
  const relatedLinks = [];
  for (const container of relatedContainers) {
    for (const link of container.querySelectorAll("a[href]")) {
      const linkText = link.textContent?.replace(/\s+/g, " ").trim().toLowerCase() || "";
      if (company && linkText && !linkText.includes(company.toLowerCase())) continue;
      relatedLinks.push(link.href);
    }
  }

  for (const candidate of [...structuredCandidates, ...relatedLinks]) {
    const website = getOfficialWebsite(candidate);
    if (website) return website;
  }
  return "";
}

function getLinkedInData() {
  const pathname = window.location.pathname;
  const externalJobId = pathname.match(/\/jobs\/view\/([^/?]+)/)?.[1] || "";
  const titleParts = document.title.split("|").map((part) => part.trim()).filter(Boolean);
  const titleFromDocument = titleParts[0] || "";
  const companyFromDocument = titleParts.length >= 3
    && /linkedin/i.test(titleParts[titleParts.length - 1])
    ? titleParts[1]
    : "";
  const companyFromLink = textFrom([
    "[class*='job-details-jobs-unified-top-card'] a[href*='/company/']",
    "[class*='jobs-unified-top-card'] a[href*='/company/']",
    "a.topcard__org-name-link",
  ]);
  return {
    portal: "LinkedIn",
    title: textFrom([
      ".job-details-jobs-unified-top-card__job-title",
      ".jobs-unified-top-card__job-title",
      "[class*='job-details-jobs-unified-top-card'] h1",
      "h1",
    ]) || titleFromDocument,
    company: textFrom([
      ".job-details-jobs-unified-top-card__company-name",
      ".jobs-unified-top-card__company-name",
      ".topcard__org-name-link",
    ]) || companyFromLink || companyFromDocument,
    location: textFrom([
      ".job-details-jobs-unified-top-card__primary-description",
      ".jobs-unified-top-card__bullet",
      ".topcard__flavor--bullet",
    ]),
    description: textFrom([
      ".jobs-description__content",
      ".jobs-box__html-content",
      ".description__text",
      "[class*='jobs-description']",
    ]),
    externalJobId,
  };
}

function getNaukriData() {
  return {
    portal: "Naukri",
    title: textFrom([".jd-header-title", "h1"]),
    company: textFrom([".jd-header-comp-name", ".comp-name"]),
    location: textFrom([".loc"]),
    description: textFrom([".jd-desc", ".dang-inner-html"]),
    externalJobId: window.location.pathname.match(/-(\d+)$/)?.[1] || "",
  };
}

function getIndeedData() {
  return {
    portal: "Indeed",
    title: textFrom([".jobsearch-JobInfoHeader-title", "[data-testid='job-title']", "h1"]),
    company: textFrom(["[data-testid='inlineHeader-companyName']", ".jobsearch-InlineCompanyRating"]),
    location: textFrom(["[data-testid='job-location']", ".jobsearch-JobInfoHeader-subtitle"]),
    description: textFrom(["#jobDescriptionText"]),
    externalJobId: new URL(window.location.href).searchParams.get("jk") || "",
  };
}

function getWellfoundData() {
  return {
    portal: "Wellfound",
    title: textFrom(["h1"]),
    company: textFrom(["[class*='company'] a", "[class*='company']"]),
    location: textFrom(["[class*='location']"]),
    description: textFrom(["[class*='description']"]),
    externalJobId: window.location.pathname.split("/").filter(Boolean).pop() || "",
  };
}

function getStructuredLocation(value) {
  const locations = Array.isArray(value) ? value : [value];
  for (const location of locations) {
    const address = location && typeof location === "object" ? location.address : null;
    if (!address || typeof address !== "object") continue;
    const country = typeof address.addressCountry === "string"
      ? address.addressCountry
      : address.addressCountry && typeof address.addressCountry.name === "string"
        ? address.addressCountry.name
        : "";
    const parts = [address.addressLocality, address.addressRegion, country]
      .filter((part) => typeof part === "string" && part.trim());
    if (parts.length > 0) return Array.from(new Set(parts)).join(", ");
  }
  return "";
}

function getStructuredDescription(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  let text = value;
  for (let pass = 0; pass < 2; pass += 1) {
    const parsed = new DOMParser().parseFromString(text, "text/html");
    const next = parsed.body.textContent || "";
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s+/g, " ").trim();
}

function getCareerPageData() {
  const posting = getStructuredJobPosting();
  const organization = posting?.hiringOrganization;
  const organizationName = organization && typeof organization === "object" ? organization.name : "";
  const identifier = posting?.identifier;
  const externalJobId = identifier && typeof identifier === "object" && typeof identifier.value === "string"
    ? identifier.value
    : typeof identifier === "string" ? identifier : "";
  const title = typeof posting?.title === "string" ? posting.title.trim() : "";
  const company = typeof organizationName === "string" ? organizationName.trim() : "";
  return {
    portal: "Career page",
    title: title || textFrom(["h1", "[data-ph-at-id*='job-title']"])
      || document.querySelector("meta[property='og:title']")?.getAttribute("content")?.trim()
      || document.title,
    company: company
      || document.querySelector("meta[property='og:site_name']")?.getAttribute("content")?.trim()
      || textFrom(["[data-ph-at-id*='company-name']", "[class*='company-name']", "[class*='employer-name']"]),
    location: getStructuredLocation(posting?.jobLocation)
      || textFrom(["[data-ph-at-id*='job-location']", "[class*='job-location']", "[class*='location']"]),
    description: getStructuredDescription(posting?.description)
      || textFrom(["[data-ph-at-id*='job-description']", "[class*='job-description']", "[class*='description']"])
      || document.body.innerText.slice(0, 20_000),
    externalJobId,
  };
}

function captureJob() {
  let data;
  if (window.location.hostname.includes("linkedin.com")) data = getLinkedInData();
  else if (window.location.hostname.includes("naukri.com")) data = getNaukriData();
  else if (window.location.hostname.includes("indeed.com")) data = getIndeedData();
  else if (window.location.hostname.includes("wellfound.com")) data = getWellfoundData();
  else data = getCareerPageData();

  const companyWebsite = getCompanyWebsite(data.company);
  let companyDomain = "";
  try { companyDomain = companyWebsite ? new URL(companyWebsite).hostname.replace(/^www\./, "") : ""; } catch {}

  return {
    ...data,
    companyDomain,
    companyWebsite,
    url: window.location.href,
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "SMART_MAIL_CAPTURE") {
    sendResponse(captureJob());
  }
  return true;
});
