```javascript
(() => {
  "use strict";

  const script = document.currentScript;
  const ENDPOINT = script?.dataset.endpoint;

  if (!ENDPOINT) {
    console.warn("TGC Analytics: missing data-endpoint.");
    return;
  }

  const SELECTOR = "[data-analytics-page]";
  const CHECK_INTERVAL_MS = 1000;
  const HEARTBEAT_SECONDS = 15;
  const IDLE_MS = 60000;
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const MIN_PAGE_SECONDS = 5;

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

  let initialized = false;
  let ending = false;
  let lastInteraction = Date.now();

  let currentPage = null;
  let currentSitePage = null;

  let requestedPageId = null;
  let transitionQueue = Promise.resolve();

  const visiblePages = new Map();

  function payload(data) {
    return {
      visitorId,
      sessionId,
      ...data
    };
  }

  async function send(data) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload(data)),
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

  function beacon(data) {
    try {
      const body = new Blob(
        [JSON.stringify(payload(data))],
        { type: "text/plain" }
      );

      return navigator.sendBeacon(ENDPOINT, body);
    } catch (error) {
      console.warn("TGC Analytics beacon:", error);
      return false;
    }
  }

  async function initialize() {
    const success = await send({
      type: "session_start",
      path: location.pathname,
      referrer: document.referrer
    });

    if (!success || ending) return;

    initialized = true;

    // The arrow-key reader uses /phase-N.html?page=X. Detect it before
    // ordinary-page tracking so these visits enter page_views, not site_page_views.
    if (getQueryReaderInfo()) {
      startQueryReaderTracking();
    } else if (document.querySelector(SELECTOR)) {
      startComicTracking();
    } else {
      startSitePageTracking();
    }
  }

  // Record PDF link clicks. These are clicks, not verified downloads.
  document.addEventListener("click", event => {
    const link = event.target.closest("a[data-analytics-pdf]");
    if (!link || !initialized || ending) return;

    const pdfId = link.dataset.analyticsPdf;
    const match = /^phase-([1-4])$/.exec(pdfId || "");

    if (!match) return;

    let pdfPath;

    try {
      const url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return;
      pdfPath = url.pathname;
    } catch {
      return;
    }

    beacon({
      type: "pdf_click",
      clickId: makeId(),
      pdfId,
      phase: match[1],
      pdfPath
    });
  }, true);

  function recordInteraction() {
    const now = Date.now();
    lastInteraction = now;

    storageSet(
      sessionStorage,
      "tgc_session_last_seen",
      now
    );

    if (
      currentPage &&
      now - currentPage.lastAccountingAt > IDLE_MS
    ) {
      currentPage.lastAccountingAt = now;
    }

    if (
      currentSitePage &&
      now - currentSitePage.lastAccountingAt > IDLE_MS
    ) {
      currentSitePage.lastAccountingAt = now;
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

  function accountTime(state) {
    if (!state) return;

    const now = Date.now();

    if (
      document.visibilityState !== "visible" ||
      now - lastInteraction > IDLE_MS
    ) {
      state.lastAccountingAt = now;
      return;
    }

    const elapsed = Math.min(
      5,
      Math.max(0, (now - state.lastAccountingAt) / 1000)
    );

    state.activeSeconds += elapsed;
    state.lastAccountingAt = now;
  }

  // --------------------------------------------------
  // ORDINARY WEBSITE PAGE TRACKING
  // --------------------------------------------------

  function startSitePageTracking() {
    const state = {
      id: makeId(),
      pageId: "site:" + location.pathname,
      path: location.pathname,
      title: document.title,
      activeSeconds: 0,
      lastAccountingAt: Date.now(),
      qualified: false,
      qualifyingPromise: null
    };

    currentSitePage = state;
  }

  async function qualifySitePage(state) {
    if (state.qualified) return true;
    if (state.qualifyingPromise) return state.qualifyingPromise;
    if (state.activeSeconds < MIN_PAGE_SECONDS) return false;

    const initialSeconds = Math.floor(state.activeSeconds);
    state.activeSeconds -= initialSeconds;

    state.qualifyingPromise = (async () => {
      const success = await send({
        type: "site_page_view",
        sitePageViewId: state.id,
        pageId: state.pageId,
        path: state.path,
        title: state.title
      });

      if (!success) {
        state.activeSeconds += initialSeconds;
        return false;
      }

      state.qualified = true;

      const heartbeatSuccess = await send({
        type: "site_heartbeat",
        sitePageViewId: state.id,
        pageId: state.pageId,
        path: state.path,
        title: state.title,
        activeSeconds: initialSeconds
      });

      if (!heartbeatSuccess) {
        state.activeSeconds += initialSeconds;
      }

      return true;
    })();

    const result = await state.qualifyingPromise;
    state.qualifyingPromise = null;
    return result;
  }

  async function flushSiteHeartbeat(state) {
    if (!state || !state.qualified) return;
    if (state.activeSeconds < HEARTBEAT_SECONDS) return;

    const seconds = Math.min(
      20,
      Math.floor(state.activeSeconds)
    );

    state.activeSeconds -= seconds;

    const success = await send({
      type: "site_heartbeat",
      sitePageViewId: state.id,
      pageId: state.pageId,
      path: state.path,
      title: state.title,
      activeSeconds: seconds
    });

    if (!success) {
      state.activeSeconds += seconds;
    }
  }

  // --------------------------------------------------
  // COMIC PAGE TRACKING
  // --------------------------------------------------

  function getPageInfo(element) {
    return {
      id: element.dataset.analyticsPage,
      phase: element.dataset.phase,
      number: Number(element.dataset.pageNumber) || null,
      element
    };
  }

  // The page-by-page reader uses URLs such as /phase-1.html?page=3.
  // Give each query-string page its own comic page ID and page_view record.
  function getQueryReaderInfo() {
    const match = location.pathname.match(/\/phase-([1-4])\.html$/i);
    if (!match) return null;

    const phase = match[1];
    const requested = Number(new URL(location.href).searchParams.get("page") || 1);
    const number = Number.isInteger(requested) && requested > 0 && requested < 10000
      ? requested
      : 1;

    return {
      id: `phase:${phase}:page:${number}`,
      phase,
      number
    };
  }

  function startQueryReaderTracking() {
    const syncPage = () => {
      const info = getQueryReaderInfo();
      if (info) changeComicPage(info);
    };

    // Initial page, browser back/forward, and history-based reader navigation.
    syncPage();
    window.addEventListener("popstate", syncPage);

    ["pushState", "replaceState"].forEach(method => {
      const original = history[method];
      if (typeof original !== "function") return;

      history[method] = function (...args) {
        const result = original.apply(this, args);
        syncPage();
        return result;
      };
    });
  }

  function getScrollPercent(state) {
    if (!state) return 0;

    const element = state.info.element;
    const rect = element.getBoundingClientRect();
    const top = window.scrollY + rect.top;

    const progress =
      (window.scrollY + window.innerHeight - top) /
      (element.offsetHeight + window.innerHeight);

    return Math.max(0, Math.min(100, Math.round(progress * 100)));
  }

  async function qualifyPage(state) {
    if (state.qualified) return true;
    if (state.qualifyingPromise) return state.qualifyingPromise;

    if (state.activeSeconds < MIN_PAGE_SECONDS) return false;

    const initialSeconds = Math.floor(state.activeSeconds);
    state.activeSeconds -= initialSeconds;

    state.qualifyingPromise = (async () => {
      const success = await send({
        type: "page_view",
        pageViewId: state.pageViewId,
        pageId: state.info.id,
        path: location.pathname,
        title: document.title,
        phase: state.info.phase,
        pageNumber: state.info.number
      });

      if (!success) {
        state.activeSeconds += initialSeconds;
        return false;
      }

      state.qualified = true;

      const heartbeatSuccess = await send({
        type: "heartbeat",
        pageViewId: state.pageViewId,
        activeSeconds: initialSeconds,
        scrollPercent: getScrollPercent(state),
        pageId: state.info.id,
        path: location.pathname,
        title: document.title,
        phase: state.info.phase,
        pageNumber: state.info.number
      });

      if (!heartbeatSuccess) {
        state.activeSeconds += initialSeconds;
      }

      return true;
    })();

    const result = await state.qualifyingPromise;
    state.qualifyingPromise = null;

    return result;
  }

  async function flushComicHeartbeat(state) {
    if (!state || !state.qualified) return;
    if (state.heartbeatPromise) return state.heartbeatPromise;
    if (state.activeSeconds < HEARTBEAT_SECONDS) return;

    const seconds = Math.min(20, Math.floor(state.activeSeconds));
    state.activeSeconds -= seconds;

    state.heartbeatPromise = (async () => {
      const success = await send({
        type: "heartbeat",
        pageViewId: state.pageViewId,
        activeSeconds: seconds,
        scrollPercent: getScrollPercent(state),
        pageId: state.info.id,
        path: location.pathname,
        title: document.title,
        phase: state.info.phase,
        pageNumber: state.info.number
      });

      if (!success) {
        state.activeSeconds += seconds;
      }
    })();

    await state.heartbeatPromise;
    state.heartbeatPromise = null;
  }

  function openComicPage(info) {
    if (!initialized || ending) return;

    currentPage = {
      info,
      pageViewId: makeId(),
      activeSeconds: 0,
      lastAccountingAt: Date.now(),
      qualified: false,
      qualifyingPromise: null,
      heartbeatPromise: null
    };
  }

  async function closeComicPage() {
    const state = currentPage;
    if (!state) return;

    accountTime(state);
    currentPage = null;

    if (!state.qualified && state.activeSeconds < MIN_PAGE_SECONDS) {
      return;
    }

    if (!state.qualified) {
      await qualifyPage(state);
    } else if (state.qualifyingPromise) {
      await state.qualifyingPromise;
    }

    if (!state.qualified) return;

    if (state.heartbeatPromise) {
      await state.heartbeatPromise;
    }

    const remainingSeconds = Math.min(
      20,
      Math.floor(state.activeSeconds)
    );

    state.activeSeconds -= remainingSeconds;

    beacon({
      type: "page_exit",
      pageViewId: state.pageViewId,
      activeSeconds: remainingSeconds,
      scrollPercent: getScrollPercent(state),
      pageId: state.info.id,
      path: location.pathname,
      title: document.title,
      phase: state.info.phase,
      pageNumber: state.info.number
    });
  }

  function changeComicPage(info) {
    if (!info || ending || requestedPageId === info.id) return;

    requestedPageId = info.id;

    transitionQueue = transitionQueue.then(async () => {
      if (ending || requestedPageId !== info.id) return;
      if (currentPage?.info.id === info.id) return;

      await closeComicPage();

      if (ending || requestedPageId !== info.id) return;

      openComicPage(info);
    }).catch(error => {
      console.warn("TGC Analytics page transition:", error);
    });
  }

  function startComicTracking() {
    const pages = document.querySelectorAll(SELECTOR);
    if (!pages.length) return;

    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          visiblePages.set(entry.target, entry.intersectionRatio);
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
        changeComicPage(getPageInfo(bestPage));
      }
    }, {
      rootMargin: "-45% 0px -45% 0px",
      threshold: 0
    });

    pages.forEach(page => observer.observe(page));

    let initialPage = null;

    if (location.hash) {
      try {
        initialPage = document.querySelector(location.hash);
      } catch {}
    }

    if (!initialPage?.matches?.(SELECTOR)) {
      initialPage = pages[0];
    }

    changeComicPage(getPageInfo(initialPage));
  }

  // --------------------------------------------------
  // ACTIVITY TIMER
  // --------------------------------------------------

  setInterval(() => {
    if (!initialized || ending) return;

    if (currentPage) {
      accountTime(currentPage);

      if (!currentPage.qualified) {
        qualifyPage(currentPage);
      } else {
        flushComicHeartbeat(currentPage);
      }
    }

    if (currentSitePage) {
      accountTime(currentSitePage);

      if (!currentSitePage.qualified) {
        qualifySitePage(currentSitePage);
      } else {
        flushSiteHeartbeat(currentSitePage);
      }
    }
  }, CHECK_INTERVAL_MS);

  document.addEventListener("visibilitychange", () => {
    const now = Date.now();

    if (currentPage) currentPage.lastAccountingAt = now;
    if (currentSitePage) currentSitePage.lastAccountingAt = now;

    if (document.visibilityState === "visible") {
      recordInteraction();
    }
  });

  // --------------------------------------------------
  // PAGE EXIT
  // --------------------------------------------------

  window.addEventListener("pagehide", () => {
    ending = true;

    // Do not wait for pending fetches here. Dispatch the beacon
    // synchronously while the browser is still handling pagehide.
    if (currentPage) {
      const state = currentPage;
      accountTime(state);

      if (state.qualified || state.activeSeconds >= MIN_PAGE_SECONDS) {
        beacon({
          type: "page_exit",
          pageViewId: state.pageViewId,
          activeSeconds: Math.min(20, Math.floor(state.activeSeconds)),
          scrollPercent: getScrollPercent(state),
          pageId: state.info.id,
          path: location.pathname,
          title: document.title,
          phase: state.info.phase,
          pageNumber: state.info.number
        });
      }

      currentPage = null;
    }

    if (currentSitePage) {
      const state = currentSitePage;
      accountTime(state);

      // Ignore very short visits. If qualification is already in flight,
      // send the exit beacon after the page-view request was initiated.
      if (
        state.qualified ||
        state.qualifyingPromise ||
        state.activeSeconds >= MIN_PAGE_SECONDS
      ) {
        beacon({
          type: "site_page_exit",
          sitePageViewId: state.id,
          pageId: state.pageId,
          path: state.path,
          title: state.title,
          activeSeconds: Math.min(20, Math.floor(state.activeSeconds))
        });
      }

      currentSitePage = null;
    }
  });

  initialize();
})();