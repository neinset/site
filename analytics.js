
(() => {
  "use strict";

  const script = document.currentScript;
  const ENDPOINT = script.dataset.endpoint;
  const SELECTOR = "[data-analytics-page]";

  const HEARTBEAT_MS = 15000;
  const CHECK_INTERVAL_MS = 1000;
  const IDLE_MS = 60000;
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const MIN_PAGE_SECONDS = 2;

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
  let lastInteraction = Date.now();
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

  // Add recently active reading time to a page
  function accountReadingTime(state) {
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

  // Record a page only after it qualifies
  async function qualifyPage(state) {
    if (
      state.qualified ||
      state.qualifying ||
      state.activeSeconds < MIN_PAGE_SECONDS
    ) {
      return state.qualifyingPromise;
    }

    state.qualifying = true;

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
        state.qualifying = false;
        return false;
      }

      state.qualified = true;

      // Count the two qualifying seconds as reading time.
      const heartbeatSuccess = await send({
        type: "heartbeat",
        pageViewId: state.pageViewId,
        activeSeconds: initialSeconds,
        scrollPercent: getScrollPercent(state)
      });

      if (!heartbeatSuccess) {
        state.activeSeconds += initialSeconds;
      }

      state.qualifying = false;
      return true;
    })();

    return state.qualifyingPromise;
  }

  // Send accumulated reading time periodically
  async function flushHeartbeat(state) {
    if (
      !state ||
      !state.qualified ||
      state.sendingHeartbeat ||
      state.activeSeconds < HEARTBEAT_MS / 1000
    ) {
      return;
    }

    const seconds = Math.floor(state.activeSeconds);
    state.activeSeconds -= seconds;
    state.sendingHeartbeat = true;

    const success = await send({
      type: "heartbeat",
      pageViewId: state.pageViewId,
      activeSeconds: seconds,
      scrollPercent: getScrollPercent(state)
    });

    if (!success) {
      state.activeSeconds += seconds;
    }

    state.sendingHeartbeat = false;
  }

  // Open a comic page locally; do not write to D1 yet.
  function openPage(info) {
    if (!initialized || ending) return;

    currentPage = {
      info,
      pageViewId: makeId(),
      activeSeconds: 0,
      lastAccountingAt: Date.now(),
      qualified: false,
      qualifying: false,
      qualifyingPromise: null,
      sendingHeartbeat: false
    };
  }

  // Close the previous comic page
  function closePage() {
    const state = currentPage;
    if (!state) return;

    accountReadingTime(state);

    currentPage = null;

    // Ignore pages that did not reach the active-reading threshold.
    if (!state.qualified && state.activeSeconds < MIN_PAGE_SECONDS) {
      return;
    }

    const exitData = {
      type: "page_exit",
      pageViewId: state.pageViewId,
      activeSeconds: Math.floor(state.activeSeconds),
      scrollPercent: getScrollPercent(state)
    };

    if (state.qualified) {
      beacon(exitData);
      return;
    }

    // If the page just reached the threshold, finish recording it
    // before sending its exit event.
    qualifyPage(state).then(success => {
      if (success) {
        beacon(exitData);
      }
    });
  }

  // Switch pages when scrolling
  function changePage(info) {
    if (currentPage?.info.id === info.id) return;

    closePage();
    openPage(info);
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

    if (
      currentPage &&
      now - currentPage.lastAccountingAt > IDLE_MS
    ) {
      currentPage.lastAccountingAt = now;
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

  // Check reading activity locally every second.
  // Database requests are only sent when a page qualifies
  // or accumulated reading time needs to be saved.
  setInterval(() => {
    if (!initialized || !currentPage || ending) return;

    const state = currentPage;

    accountReadingTime(state);

    if (!state.qualified) {
      qualifyPage(state);
      return;
    }

    flushHeartbeat(state);

    storageSet(
      sessionStorage,
      "tgc_session_last_seen",
      Date.now()
    );

  }, CHECK_INTERVAL_MS);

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

  // Reset the reading clock when the tab is hidden or restored.
  document.addEventListener("visibilitychange", () => {
    if (currentPage) {
      currentPage.lastAccountingAt = Date.now();
    }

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
