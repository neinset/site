
(() => {
  "use strict";

  const script = document.currentScript;
  const ENDPOINT = script.dataset.endpoint;
  const SELECTOR = "[data-analytics-page]";

  const HEARTBEAT_MS = 15000;
  const IDLE_MS = 60000;
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

  // Anonymous identifiers
  function makeId() {
    return crypto.randomUUID().replace(/-/g, "");
  }

  function storageGet(storage, key) {
    try {
      return storage.getItem(key);
    } catch {
      return null;
    }
  }

  function storageSet(storage, key, value) {
    try {
      storage.setItem(key, value);
    } catch {}
  }

  function getVisitorId() {
    let id = storageGet(localStorage, "tgc_visitor_id");

    if (!id) {
      id = makeId();
      storageSet(localStorage, "tgc_visitor_id", id);
    }

    return id;
  }

  function getSessionId() {
    const now = Date.now();

    let id = storageGet(sessionStorage, "tgc_session_id");
    const last = Number(
      storageGet(sessionStorage, "tgc_session_last_seen") || 0
    );

    if (!id || now - last > SESSION_TIMEOUT_MS) {
      id = makeId();
      storageSet(sessionStorage, "tgc_session_id", id);
    }

    storageSet(sessionStorage, "tgc_session_last_seen", now);

    return id;
  }

  const visitorId = getVisitorId();
  const sessionId = getSessionId();

  // Reading state
  let currentPage = null;
  let currentPageViewId = null;
  let lastInteraction = Date.now();
  let lastAccountingAt = Date.now();
  let initialized = false;
  let ending = false;

  const visiblePages = new Map();

  // Send an event to the Worker
  async function send(data) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          visitorId,
          sessionId,
          ...data
        }),
        keepalive: true
      });

      if (!response.ok) {
        console.warn("TGC Analytics:", response.status);
      }

      return response.ok;

    } catch (error) {
      console.warn("TGC Analytics:", error);
      return false;
    }
  }

  // sendBeacon uses text/plain to avoid a CORS preflight.
  // The Worker can still parse the JSON body.
  function beacon(data) {
    const payload = new Blob(
      [JSON.stringify({
        visitorId,
        sessionId,
        ...data
      })],
      { type: "text/plain" }
    );

    return navigator.sendBeacon(ENDPOINT, payload);
  }

  // Start the reading session
  async function initialize() {
    const success = await send({
      type: "session_start",
      path: location.pathname,
      referrer: document.referrer
    });

    if (!success) return;

    initialized = true;
    startPageTracking();
  }

  // Read comic page information
  function getPageInfo(element) {
    return {
      id: element.dataset.analyticsPage,
      phase: element.dataset.phase,
      number: Number(element.dataset.pageNumber) || null,
      element
    };
  }

  // Current page scroll progress
  function getScrollPercent() {
    if (!currentPage) return 0;

    const element = currentPage.element;
    const rect = element.getBoundingClientRect();

    const top = window.scrollY + rect.top;

    const progress =
      (window.scrollY + window.innerHeight - top) /
      (element.offsetHeight + window.innerHeight);

    return Math.max(0, Math.min(100, Math.round(progress * 100)));
  }

  // Calculate only recently active reading time
  function getActiveSeconds() {
    const now = Date.now();

    if (
      document.visibilityState !== "visible" ||
      now - lastInteraction > IDLE_MS
    ) {
      lastAccountingAt = now;
      return 0;
    }

    const seconds = Math.min(
      20,
      Math.max(0, (now - lastAccountingAt) / 1000)
    );

    lastAccountingAt = now;

    return seconds;
  }

  // Open a comic page
  async function openPage(info) {
    if (!initialized || ending) return;

    const pageViewId = makeId();

    currentPage = info;
    currentPageViewId = pageViewId;
    lastAccountingAt = Date.now();

    await send({
      type: "page_view",
      pageViewId,
      pageId: info.id,
      path: location.pathname,
      title: document.title,
      phase: info.phase,
      pageNumber: info.number
    });
  }

  // Close the previous comic page
  function closePage() {
    if (!currentPageViewId) return;

    const pageViewId = currentPageViewId;

    const activeSeconds = getActiveSeconds();
    const scrollPercent = getScrollPercent();

    currentPage = null;
    currentPageViewId = null;

    beacon({
      type: "page_exit",
      pageViewId,
      activeSeconds,
      scrollPercent
    });
  }

  // Switch pages when scrolling
  async function changePage(info) {
    if (currentPage?.id === info.id) return;

    closePage();
    await openPage(info);
  }

  // Track user interaction
  function recordInteraction() {
    const now = Date.now();

    lastInteraction = now;

    storageSet(
      sessionStorage,
      "tgc_session_last_seen",
      now
    );

    // Do not count the idle period preceding this interaction.
    if (now - lastAccountingAt > IDLE_MS) {
      lastAccountingAt = now;
    }
  }

  [
    "scroll",
    "pointerdown",
    "keydown",
    "touchstart"
  ].forEach(event => {
    window.addEventListener(event, recordInteraction, {
      passive: true
    });
  });

  // Periodically record active reading
  setInterval(() => {
    if (
      !initialized ||
      !currentPageViewId ||
      ending
    ) return;

    const activeSeconds = getActiveSeconds();

    if (activeSeconds <= 0) return;

    send({
      type: "heartbeat",
      pageViewId: currentPageViewId,
      activeSeconds,
      scrollPercent: getScrollPercent()
    });

    storageSet(
      sessionStorage,
      "tgc_session_last_seen",
      Date.now()
    );

  }, HEARTBEAT_MS);

  // Track individual scrolling comic pages
  function startPageTracking() {
    const pages = document.querySelectorAll(SELECTOR);

    if (!pages.length) return;

    const observer = new IntersectionObserver(entries => {

      entries.forEach(entry => {
        if (entry.isIntersecting) {
          visiblePages.set(
            entry.target,
            entry.intersectionRatio
          );
        } else {
          visiblePages.delete(entry.target);
        }
      });

      let bestPage = null;
      let bestRatio = -1;

      visiblePages.forEach((ratio, element) => {
        if (ratio > bestRatio) {
          bestRatio = ratio;
          bestPage = element;
        }
      });

      if (bestPage) {
        changePage(getPageInfo(bestPage));
      }

    }, {
      rootMargin: "-45% 0px -45% 0px",
      threshold: 0
    });

    pages.forEach(page => observer.observe(page));

    // Determine the initial page, including direct hash links.
    const initialPage =
      document.querySelector(location.hash) ||
      pages[0];

    if (initialPage.matches?.(SELECTOR)) {
      openPage(getPageInfo(initialPage));
    } else {
      openPage(getPageInfo(pages[0]));
    }
  }

  // Resume activity after returning to the tab
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      recordInteraction();
    }
  });

  // Record the final page when leaving
  window.addEventListener("pagehide", () => {
    ending = true;
    closePage();
  });

  initialize();

})();
