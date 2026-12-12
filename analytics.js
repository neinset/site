
(() => {
  "use strict";

  const script = document.currentScript;
  const ENDPOINT = script.dataset.endpoint;
  const SELECTOR = "[data-analytics-page]";

  const CHECK_INTERVAL_MS = 1000;
  const HEARTBEAT_SECONDS = 15;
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

  let requestedPageId = null;
  let transitionQueue = Promise.resolve();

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

    if (!success || ending) return;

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

  // Calculate scroll progress for a specific page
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

  // Accumulate recently active reading time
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

  // Record a page only after two active seconds
  async function qualifyPage(state) {
    if (state.qualified) return true;

    if (state.qualifyingPromise) {
      return state.qualifyingPromise;
    }

    if (state.activeSeconds < MIN_PAGE_SECONDS) {
      return false;
    }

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

      // Record the qualifying time.
      const heartbeatSuccess = await send({
        type: "heartbeat",
        pageViewId: state.pageViewId,
        activeSeconds: initialSeconds,
        scrollPercent: getScrollPercent(state)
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

  // Save accumulated reading time
  async function flushHeartbeat(state) {
    if (!state || !state.qualified) return;

    if (state.heartbeatPromise) {
      return state.heartbeatPromise;
    }

    if (state.activeSeconds < HEARTBEAT_SECONDS) {
      return;
    }

    const seconds = Math.min(20, Math.floor(state.activeSeconds));

    state.activeSeconds -= seconds;

    state.heartbeatPromise = (async () => {
      const success = await send({
        type: "heartbeat",
        pageViewId: state.pageViewId,
        activeSeconds: seconds,
        scrollPercent: getScrollPercent(state)
      });

      if (!success) {
        state.activeSeconds += seconds;
      }
    })();

    await state.heartbeatPromise;
    state.heartbeatPromise = null;
  }

  // Open a comic page locally; no database write yet.
  function openPage(info) {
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

  // Close a page after finishing any pending requests.
  async function closePage() {
    const state = currentPage;

    if (!state) return;

    accountReadingTime(state);

    currentPage = null;

    // Ignore pages that never reached the threshold.
    if (!state.qualified && state.activeSeconds < MIN_PAGE_SECONDS) {
      return;
    }

    // If the page reached the threshold just before closing,
    // finish creating its page view first.
    if (!state.qualified) {
      await qualifyPage(state);
    } else if (state.qualifyingPromise) {
      await state.qualifyingPromise;
    }

    if (!state.qualified) return;

    // Wait for any heartbeat already in progress.
    if (state.heartbeatPromise) {
      await state.heartbeatPromise;
    }

    // Send only the remaining, not-yet-recorded time.
    const remainingSeconds = Math.min(
      20,
      Math.floor(state.activeSeconds)
    );

    state.activeSeconds -= remainingSeconds;

    beacon({
      type: "page_exit",
      pageViewId: state.pageViewId,
      activeSeconds: remainingSeconds,
      scrollPercent: getScrollPercent(state)
    });
  }

  // Serialize page changes to avoid overlapping requests.
  function changePage(info) {
    if (!info || ending || requestedPageId === info.id) return;

    requestedPageId = info.id;

    transitionQueue = transitionQueue.then(async () => {
      if (ending || requestedPageId !== info.id) return;

      if (currentPage?.info.id === info.id) return;

      await closePage();

      if (ending || requestedPageId !== info.id) return;

      openPage(info);
    }).catch(error => {
      console.warn("TGC Analytics page transition:", error);
    });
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
  // Database requests happen only when necessary.
  setInterval(() => {
    if (!initialized || !currentPage || ending) return;

    const state = currentPage;

    accountReadingTime(state);

    if (!state.qualified) {
      qualifyPage(state);
      return;
    }

    flushHeartbeat(state);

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
    let initialPage = null;

    if (location.hash) {
      try {
        initialPage = document.querySelector(location.hash);
      } catch {}
    }

    if (!initialPage?.matches?.(SELECTOR)) {
      initialPage = pages[0];
    }

    changePage(getPageInfo(initialPage));
  }

  // Exclude time spent with the tab hidden.
  document.addEventListener("visibilitychange", () => {
    if (currentPage) {
      currentPage.lastAccountingAt = Date.now();
    }

    if (document.visibilityState === "visible") {
      recordInteraction();
    }
  });

  // Record the final page when leaving.
  window.addEventListener("pagehide", () => {
    ending = true;
    closePage();
  });

  initialize();

})();
