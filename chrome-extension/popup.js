const appUrlInput = document.querySelector("#app-url");
const jobUrlInput = document.querySelector("#job-url");
const companyDomainInput = document.querySelector("#company-domain");
const captureButton = document.querySelector("#capture");
const status = document.querySelector("#status");

const jobPortalHosts = [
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

function isJobPortalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  return jobPortalHosts.some((portalHost) => host === portalHost || host.endsWith(`.${portalHost}`))
    || host.includes("career")
    || host.split(".").some((label) => /^jobs?$/.test(label));
}

function findJobPosting(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = findJobPosting(item);
      if (match) return match;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  if (types.some((type) => typeof type === "string" && type.toLowerCase() === "jobposting")) return value;
  for (const child of Object.values(value)) {
    const match = findJobPosting(child);
    if (match) return match;
  }
  return null;
}

function textContent(value) {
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

function metaContent(documentPage, selector) {
  return documentPage.querySelector(selector)?.getAttribute("content")?.trim() || "";
}

function valueName(value) {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && typeof value.name === "string" ? value.name : "";
}

function getJobLocation(value) {
  const locations = Array.isArray(value) ? value : [value];
  for (const location of locations) {
    if (!location || typeof location !== "object") continue;
    const address = location.address;
    if (!address || typeof address !== "object") continue;
    const parts = [address.addressLocality, address.addressRegion, valueName(address.addressCountry)]
      .filter((part) => typeof part === "string" && part.trim());
    if (parts.length > 0) return Array.from(new Set(parts)).join(", ");
  }
  return "";
}

async function captureJobFromUrl(jobUrl) {
  let response;
  try {
    response = await fetch(jobUrl, {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error("Could not load that job link. Try opening the listing in a tab and capture it there.");
  }
  if (!response.ok) throw new Error(`The job page returned HTTP ${response.status}.`);
  const html = await response.text();
  if (html.length > 5_000_000) throw new Error("That job page is too large to read.");

  const page = new DOMParser().parseFromString(html, "text/html");
  let posting = null;
  for (const script of page.querySelectorAll("script[type='application/ld+json']")) {
    try {
      posting = findJobPosting(JSON.parse(script.textContent || ""));
    } catch {
      continue;
    }
    if (posting) break;
  }
  const organization = posting?.hiringOrganization;
  const organizationName = organization && typeof organization === "object" ? organization.name : "";
  const title = typeof posting?.title === "string"
    ? posting.title.trim()
    : metaContent(page, "meta[property='og:title']") || page.querySelector("h1")?.textContent?.trim() || page.title;
  const company = typeof organizationName === "string" && organizationName.trim()
    ? organizationName.trim()
    : metaContent(page, "meta[property='og:site_name']");
  if (!title || !company) {
    throw new Error("Could not find the job title and company in that page. Open the listing in a tab and capture it there.");
  }

  const requestedUrl = new URL(jobUrl);
  const canonicalUrl = page.querySelector("link[rel='canonical']")?.getAttribute("href")
    || metaContent(page, "meta[property='og:url']");
  let resolvedJobUrl = response.url || requestedUrl.toString();
  if (canonicalUrl) {
    try {
      const parsedCanonical = new URL(canonicalUrl, requestedUrl);
      if (parsedCanonical.origin === requestedUrl.origin) resolvedJobUrl = parsedCanonical.toString();
    } catch {}
  }

  const identifier = posting?.identifier;
  const externalJobId = identifier && typeof identifier === "object" && typeof identifier.value === "string"
    ? identifier.value
    : typeof identifier === "string" ? identifier : "";
  const structuredDescription = textContent(posting?.description);
  const description = structuredDescription
    || textContent(metaContent(page, "meta[property='og:description']"))
    || textContent(page.body?.innerText || "");
  const candidates = organization && typeof organization === "object"
    ? [organization.url, ...(Array.isArray(organization.sameAs) ? organization.sameAs : [organization.sameAs])]
    : [];
  let companyWebsite = "";
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    try {
      const websiteUrl = new URL(candidate, requestedUrl);
      if (!["http:", "https:"].includes(websiteUrl.protocol) || isJobPortalHost(websiteUrl.hostname)) continue;
      if (websiteUrl.hostname.toLowerCase() === requestedUrl.hostname.toLowerCase()
        && isJobPortalHost(requestedUrl.hostname)) continue;
      companyWebsite = websiteUrl.origin;
      break;
    } catch {}
  }

  const addressFromPage = getJobLocation(posting?.jobLocation);
  const jobIdFromUrl = requestedUrl.pathname.match(/\/jobs?\/([^/]+)/i)?.[1] || "";
  return {
    portal: "Career page",
    title,
    company,
    location: addressFromPage,
    description: description.slice(0, 20_000),
    externalJobId: externalJobId || jobIdFromUrl,
    companyWebsite,
    companyDomain: companyWebsite ? new URL(companyWebsite).hostname.replace(/^www\./, "") : "",
    url: resolvedJobUrl,
  };
}

async function captureJobFromActiveTab(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "SMART_MAIL_CAPTURE" });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      return await chrome.tabs.sendMessage(tabId, { type: "SMART_MAIL_CAPTURE" });
    } catch {
      throw new Error("Could not read this page. Enter its job link above, or open a public career listing and try again.");
    }
  }
}

chrome.storage.local.get(["smartMailAppUrl"], (stored) => {
  appUrlInput.value = stored.smartMailAppUrl || "http://localhost:3000";
});

captureButton.addEventListener("click", async () => {
  captureButton.disabled = true;
  status.textContent = "Capturing the job and starting contact search...";

  try {
    let appUrl;
    try {
      const parsedAppUrl = new URL(appUrlInput.value.trim());
      const localHttp = parsedAppUrl.protocol === "http:"
        && ["localhost", "127.0.0.1"].includes(parsedAppUrl.hostname);
      if (parsedAppUrl.protocol !== "https:" && !localHttp) {
        throw new Error("Use an HTTPS app URL, or HTTP on localhost for local development.");
      }
      appUrl = parsedAppUrl.origin;
      appUrlInput.value = appUrl;
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error("Enter a valid Smart Mail app URL.");
      }
      throw error;
    }
    await chrome.storage.local.set({ smartMailAppUrl: appUrl });

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("Could not access the active tab.");

    let parsedJobUrl = null;
    if (jobUrlInput.value.trim()) {
      try {
        parsedJobUrl = new URL(jobUrlInput.value.trim());
      } catch {
        throw new Error("Enter a valid job link URL.");
      }
      if (parsedJobUrl.protocol !== "http:" && parsedJobUrl.protocol !== "https:") {
        throw new Error("The job link URL must use HTTP or HTTPS.");
      }
    }

    const job = parsedJobUrl
      ? await captureJobFromUrl(parsedJobUrl.toString())
      : await captureJobFromActiveTab(tab.id);
    if (!job?.title || !job?.company) {
      throw new Error("Could not read the job title and company. Check the listing details and try again.");
    }

    let linkCompanyDomain = "";
    const linkHost = new URL(job.url).hostname.toLowerCase().replace(/^www\./, "");
    if (!isJobPortalHost(linkHost)) linkCompanyDomain = linkHost;
    const companyDomain = companyDomainInput.value.trim() || job.companyDomain || linkCompanyDomain;
    companyDomainInput.value = companyDomain;
    if (companyDomain) job.companyDomain = companyDomain;

    const response = await fetch(`${appUrl}/api/jobs/capture`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Extension-Request": "1",
      },
      body: JSON.stringify(job),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not save this job.");

    status.textContent = `Captured "${data.job.title}" at ${data.job.company}. Starting contact search...`;
    jobUrlInput.value = "";
    companyDomainInput.value = "";
    await chrome.tabs.create({
      url: `${appUrl}/outreach/prepare?jobId=${encodeURIComponent(data.job.id)}&autoSearch=1`,
    });
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "Could not capture this job.";
  } finally {
    captureButton.disabled = false;
  }
});
