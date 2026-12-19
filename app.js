/* ──────────────────────────────────────────────────────────────
   AI 비서실 — dashboard logic (public, no secrets)
   · 구글 로그인 게이트 (GIS) → 세션 토큰은 sessionStorage에만
   · 기본 탭은 에이전트 채팅방, 기본 모드는 자동 회의 4턴 (meeting_turns = 4)
   · 📂 전체 앱 연동 토글은 기본 ON (localStorage 유지) — 최근 워크스페이스
     연동 현황 스냅샷을 회의 주제 뒤에 붙여 보낸다
   · 탭 1 비서실 지시 : 대상 선택 → 1회 질문 → 25초 폴링 → 표시 즉시 ack
   · 탭 2 에이전트 채팅방 : 15초마다 feed 동기화, 정리/되돌리기는 화면에서만
   ────────────────────────────────────────────────────────────── */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var API_BASE = String(CFG.RELAY_API_BASE || "").replace(/\/+$/, "");
  var GOOGLE_CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || "").trim();

  var MUSE = "메타 뮤즈";
  var PICKLE = "피클 AI";
  var CLAUDE = "클로드";
  var MEETING_HEADER = /^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*/;
  var TURN_CHOICES = [4, 6, 8];
  var CONTEXT_MARKER = "[참고: 구글 워크스페이스 연동 현황]";
  var CTX_STORAGE_KEY = "ai_office_include_ctx";
  var MAX_SEND_CHARS = 3900;
  var DEFAULTS_VERSION = "2";
  var POLL_DESK_MS = 25000;
  var POLL_ROOM_MS = 15000;
  var REQUEST_TIMEOUT_MS = 25000;
  var SEND_TIMEOUT_MS = 45000;
  var AUTH_TIMEOUT_MS = 60000;
  var DESK_LOG_LIMIT = 30;

  var K = {
    session: "aiOffice.session",
    turns: "aiOffice.meetingTurns",
    tab: "aiOffice.tab",
    mode: "aiOffice.mode",
    deskLog: "aiOffice.deskLog",
    cleared: "aiOffice.cleared",
    defaultsVersion: "aiOffice.defaultsVersion"
  };

  function $(sel) {
    return document.querySelector(sel);
  }

  function $$(sel) {
    return Array.prototype.slice.call(document.querySelectorAll(sel));
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  var state = {
    session: null,
    tab: "room",
    deskTarget: MUSE,
    roomTarget: MUSE,
    mode: "meeting",
    turns: 4,
    includeContext: true,
    deskLog: [],
    feed: [],
    cleared: Object.create(null),
    undoStack: [],
    deskTimer: null,
    roomTimer: null,
    feedKey: "",
    gsiTries: 0
  };

  /* ───────────────────────── 공통 유틸 ───────────────────────── */

  function toast(message) {
    var node = $("#toast");
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    node.classList.add("is-on");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () {
      node.classList.remove("is-on");
      setTimeout(function () {
        node.hidden = true;
      }, 200);
    }, 2400);
  }

  function timeLabel(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      });
    } catch (err) {
      return "";
    }
  }

  function stripMeetingHeader(text) {
    return String(text || "").replace(MEETING_HEADER, "");
  }

  function answererOf(item) {
    if (!item) return MUSE;
    if (item.source === "pickle" || item.target === PICKLE) return PICKLE;
    if (item.source === "claude" || item.target === CLAUDE || item.target === "claude") return CLAUDE;
    return MUSE;
  }

  function agentKey(name) {
    if (name === PICKLE || name === "pickle") return "pickle";
    if (name === CLAUDE || name === "claude") return "claude";
    return "muse";
  }

  function agentIcon(name) {
    var key = agentKey(name);
    if (key === "pickle") return "🥒";
    if (key === "claude") return "✳️";
    return "🎵";
  }

  function agentName(name) {
    var key = agentKey(name);
    if (key === "pickle") return PICKLE;
    if (key === "claude") return CLAUDE;
    return MUSE;
  }

  function isMeeting(item) {
    return Boolean(item.meeting_id) && Number(item.max_turns || 1) > 1;
  }

  function nearBottom(node, slack) {
    if (!node) return true;
    return node.scrollHeight - node.scrollTop - node.clientHeight < (slack || 90);
  }

  /* ───────────────────────── API ───────────────────────── */

  function timeoutMessage(ms) {
    return (
      "응답이 " + Math.round(ms / 1000) + "초 안에 오지 않았어요. " +
      "서버가 깨어나는 중일 수 있으니 잠시 뒤 다시 시도해 주세요."
    );
  }

  var wakeTried = false;

  // Render 무료 인스턴스는 잠들었다 깨어나면 첫 응답이 늦다. 페이지가 열리면
  // 가벼운 /health 로 먼저 깨워 두어 로그인·전송이 기다리지 않게 한다.
  function wakeRelay() {
    if (wakeTried || !API_BASE) return;
    wakeTried = true;
    try {
      fetch(API_BASE + "/health", { cache: "no-store", credentials: "omit" }).catch(function () {
        /* 깨우기 실패는 조용히 넘긴다 */
      });
    } catch (err) {
      /* ignore */
    }
  }

  function api(path, options) {
    var opts = options || {};
    var headers = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.auth !== false && state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }
    var timeoutMs = Number(opts.timeout) > 0 ? Number(opts.timeout) : REQUEST_TIMEOUT_MS;
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timedOut = false;
    var timer = controller
      ? setTimeout(function () {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
    function done() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
    return fetch(API_BASE + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      cache: "no-store",
      credentials: "omit",
      signal: controller ? controller.signal : undefined
    }).then(
      function (res) {
        // 로그인 요청(auth:false)의 401은 로그인 실패로 다룬다. 그 외 401은 세션 만료.
        if (res.status === 401 && opts.auth !== false) {
          done();
          handleUnauthorized();
          throw new Error("세션이 만료됐어요. 다시 로그인해 주세요.");
        }
        return res
          .json()
          .catch(function () {
            if (timedOut) throw new Error(timeoutMessage(timeoutMs));
            return null;
          })
          .then(function (data) {
            done();
            if (!res.ok) {
              var detail = data && data.detail;
              if (detail && typeof detail !== "string") {
                try {
                  detail = JSON.stringify(detail);
                } catch (err) {
                  detail = "HTTP " + res.status;
                }
              }
              throw new Error(detail || "HTTP " + res.status);
            }
            return data || {};
          });
      },
      function (err) {
        done();
        if (timedOut) throw new Error(timeoutMessage(timeoutMs));
        throw new Error("서버에 닿지 못했어요 (" + (err && err.message ? err.message : "network") + ")");
      }
    );
  }

  function setBusy(busy, selector) {
    var button = $(selector);
    if (!button) return;
    button.disabled = Boolean(busy);
    button.textContent = busy ? "보내는 중" : "보내기";
  }

  /* ───────────────────────── 세션 ───────────────────────── */

  function loadSession() {
    try {
      var raw = sessionStorage.getItem(K.session);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.token) return null;
      if (saved.expires_at && Date.parse(saved.expires_at) <= Date.now()) {
        sessionStorage.removeItem(K.session);
        return null;
      }
      return saved;
    } catch (err) {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    try {
      sessionStorage.setItem(K.session, JSON.stringify(session));
    } catch (err) {
      /* sessionStorage full/blocked */
    }
  }

  function clearSession() {
    state.session = null;
    try {
      sessionStorage.removeItem(K.session);
    } catch (err) {
      /* ignore */
    }
    state.deskLog = [];
    state.feed = [];
    state.feedKey = "";
    state.cleared = Object.create(null);
    state.undoStack = [];
    try {
      sessionStorage.removeItem(K.deskLog);
      sessionStorage.removeItem(K.cleared);
    } catch (err) {
      /* ignore */
    }
  }

  function handleUnauthorized() {
    stopTimers();
    clearSession();
    showLogin("세션이 만료됐어요. 다시 로그인해 주세요.");
  }

  /* ───────────────────────── 로그인 ───────────────────────── */

  function showLogin(helpText) {
    stopTimers();
    wakeRelay();
    $("#shell").hidden = true;
    $("#login").hidden = false;
    initGoogleButton(helpText);
  }

  function initGoogleButton(helpText) {
    var slot = $("#gsi-slot");
    var help = $("#login-help");
    if (!slot || !help) return;
    slot.innerHTML = "";

    if (!GOOGLE_CLIENT_ID || !API_BASE) {
      help.innerHTML =
        "설정이 아직 비어 있어요.<br /><code>config.js</code>의 <code>GOOGLE_CLIENT_ID</code>와 " +
        "<code>RELAY_API_BASE</code>를 채운 뒤 새로고침해 주세요.";
      return;
    }

    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      if (state.gsiTries > 25) {
        help.textContent =
          "구글 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인하고 새로고침해 주세요.";
        return;
      }
      state.gsiTries += 1;
      if (helpText) help.textContent = helpText;
      else help.textContent = "구글 로그인을 준비하는 중이에요…";
      setTimeout(function () {
        initGoogleButton(helpText);
      }, 320);
      return;
    }

    try {
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: onGoogleCredential,
        ux_mode: "popup",
        auto_select: false,
        cancel_on_tap_outside: true,
        use_fedcm_for_prompt: true
      });
      window.google.accounts.id.renderButton(slot, {
        type: "standard",
        theme: "filled_black",
        size: "large",
        shape: "pill",
        text: "signin_with",
        logo_alignment: "left",
        locale: "ko",
        width: 260
      });
      help.textContent = helpText || "허용된 구글 계정으로만 들어갈 수 있어요.";
    } catch (err) {
      help.textContent = "구글 로그인 초기화에 실패했어요: " + err.message;
    }
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) return;
    var help = $("#login-help");
    if (help) help.textContent = "확인 중…";
    api("/api/auth/google", {
      method: "POST",
      body: { id_token: response.credential },
      auth: false,
      timeout: AUTH_TIMEOUT_MS
    })
      .then(function (data) {
        saveSession({
          token: data.token,
          email: data.email,
          expires_at: data.expires_at
        });
        enterApp();
      })
      .catch(function (err) {
        if (help) help.textContent = "로그인 실패: " + err.message;
      });
  }

  function signOut() {
    try {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch (err) {
      /* ignore */
    }
    stopTimers();
    clearSession();
    showLogin("로그아웃했어요. 다시 들어가려면 구글 계정으로 로그인해 주세요.");
  }

  /* ───────────────────────── 앱 진입 ───────────────────────── */

  function enterApp() {
    $("#login").hidden = true;
    $("#shell").hidden = false;
    $("#user-email").textContent = state.session.email || "";
    $("#user-email").title = state.session.email || "";

    restoreDeskLog();
    setMode(state.mode, true);
    setTurns(state.turns, true);
    applyIncludeContext(state.includeContext, true);
    applyTarget(state.deskTarget, true);
    applyTarget(state.roomTarget, true);
    syncHints();

    switchTab(state.tab);
  }

  function stopTimers() {
    if (state.deskTimer) {
      clearInterval(state.deskTimer);
      state.deskTimer = null;
    }
    if (state.roomTimer) {
      clearInterval(state.roomTimer);
      state.roomTimer = null;
    }
  }

  function startTimers() {
    stopTimers();
    if (!state.session) return;
    if (state.tab === "desk") {
      state.deskTimer = setInterval(function () {
        if (!document.hidden) pollDeskReplies();
      }, POLL_DESK_MS);
    } else {
      state.roomTimer = setInterval(function () {
        if (!document.hidden) loadFeed();
      }, POLL_ROOM_MS);
    }
  }

  /* ───────────────────────── 탭 ───────────────────────── */

  function switchTab(tab, silent) {
    state.tab = tab === "room" ? "room" : "desk";
    try {
      sessionStorage.setItem(K.tab, state.tab);
    } catch (err) {
      /* ignore */
    }
    var desk = state.tab === "desk";
    $("#panel-desk").hidden = !desk;
    $("#panel-room").hidden = desk;
    $("#tab-desk").classList.toggle("is-active", desk);
    $("#tab-room").classList.toggle("is-active", !desk);
    $("#tab-desk").setAttribute("aria-selected", String(desk));
    $("#tab-room").setAttribute("aria-selected", String(!desk));

    if (desk) {
      renderDesk();
      if (!silent) pollDeskReplies();
    } else {
      loadFeed();
    }
    startTimers();
  }

  /* ───────────────────────── 비서실 지시 ───────────────────────── */

  function restoreDeskLog() {
    try {
      var raw = sessionStorage.getItem(K.deskLog);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (Array.isArray(saved)) state.deskLog = saved.slice(-DESK_LOG_LIMIT);
    } catch (err) {
      /* ignore */
    }
  }

  function persistDeskLog() {
    try {
      sessionStorage.setItem(K.deskLog, JSON.stringify(state.deskLog.slice(-DESK_LOG_LIMIT)));
    } catch (err) {
      /* ignore */
    }
  }

  function upsertDeskCard(item) {
    if (!item || !item.id) return;
    var card = {
      id: item.id,
      message: item.message || "",
      target: item.target || answererOf(item),
      source: item.source,
      status: item.status,
      reply: item.reply || null,
      repliedAt: item.replied_at || null,
      createdAt: item.created_at || new Date().toISOString()
    };
    for (var i = 0; i < state.deskLog.length; i += 1) {
      if (state.deskLog[i].id === card.id) {
        state.deskLog[i] = Object.assign({}, state.deskLog[i], card);
        return;
      }
    }
    state.deskLog.push(card);
    if (state.deskLog.length > DESK_LOG_LIMIT) {
      state.deskLog = state.deskLog.slice(-DESK_LOG_LIMIT);
    }
  }

  function renderDesk() {
    var log = $("#desk-log");
    if (!log) return;
    log.innerHTML = "";
    if (!state.deskLog.length) {
      var empty = el("p", "empty");
      empty.innerHTML = "아직 지시한 게 없어요.<br />아래에 한 가지만 적어 보세요.";
      log.appendChild(empty);
      return;
    }

    state.deskLog.forEach(function (card) {
      var box = el("article", "desk-card");
      box.appendChild(el("div", "desk-who", "나 → " + agentName(card.target || answererOf(card))));

      var question = el("p", "desk-text", card.message);
      box.appendChild(question);

      if (card.reply) {
        var who = card.target === PICKLE || card.source === "pickle" ? PICKLE : answererOf(card);
        var answer = el("div", "desk-a " + agentKey(who));
        var head = el("div", "desk-a-head");
        head.appendChild(el("span", "dot", agentIcon(who)));
        head.appendChild(el("span", null, agentName(who)));
        head.appendChild(el("span", "time", timeLabel(card.repliedAt)));
        answer.appendChild(head);
        answer.appendChild(el("p", "desk-reply", card.reply));
        box.appendChild(answer);
      } else {
        var waiting = el("div", "waiting");
        waiting.appendChild(el("span", "waiting-dots", "•••"));
        waiting.appendChild(el("span", null, "다음 답변을 기다려요"));
        box.appendChild(waiting);
      }

      log.appendChild(box);
    });
  }

  function pollDeskReplies() {
    if (!state.session) return Promise.resolve();
    return api("/api/muse-chat/replies?unacked_only=true&limit=50", { timeout: 20000 })
      .then(function (data) {
        var fresh = (data.replies || []).filter(function (item) {
          return !item.meeting_id;
        });
        if (!fresh.length) return null;
        fresh.forEach(upsertDeskCard);
        renderDesk();
        persistDeskLog();
        // 화면에 띄운 즉시 확인 처리 → 다음 폴링에서 다시 뜨지 않게.
        var ids = fresh.map(function (item) {
          return item.id;
        });
        return api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } });
      })
      .catch(function () {
        /* 폴링 실패는 조용히 넘어가고 다음 주기에 다시 시도 */
        return null;
      });
  }

  function sendDesk(event) {
    if (event) event.preventDefault();
    if (!state.session) return;
    var button = $("#desk-send");
    if (button && button.disabled) return;
    var input = $("#desk-input");
    var message = (input.value || "").trim();
    if (!message) {
      input.focus();
      return;
    }
    var target = state.deskTarget;
    setBusy(true, "#desk-send");
    var ctxPromise = state.includeContext ? latestWorkspaceContext() : Promise.resolve(null);
    ctxPromise
      .then(function (ctx) {
        return api("/api/muse-chat/send", {
          method: "POST",
          timeout: SEND_TIMEOUT_MS,
          body: {
            message: composeMessage(message, ctx),
            source: target === PICKLE ? "pickle" : target === CLAUDE ? "claude" : "web",
            target: target
          }
        });
      })
      .then(function (data) {
        input.value = "";
        upsertDeskCard(data.item);
        renderDesk();
        persistDeskLog();
        toast(target + "에게 보냈어요");
        // 답이 빨리 오는 경우를 위해 한 번 더 짧게 확인한다 (기본 폴링은 25초).
        setTimeout(pollDeskReplies, 4000);
        setTimeout(pollDeskReplies, 9000);
      })
      .catch(function (err) {
        toast("보내지 못했어요 · " + err.message);
      })
      .then(function () {
        setBusy(false, "#desk-send");
      });
  }

  /* ───────────────────────── 채팅방 ───────────────────────── */

  function loadFeed() {
    if (!state.session) return Promise.resolve();
    var scroll = $("#room-scroll");
    var stick = nearBottom(scroll);
    return api("/api/agent-chat/feed?limit=200", { timeout: 20000 })
      .then(function (data) {
        var feed = data.feed || [];
        var key = feed
          .map(function (item) {
            return [item.id, item.status, item.reply ? 1 : 0, item.replied_at || ""].join(":");
          })
          .join("|");
        state.feed = feed;
        if (key !== state.feedKey) {
          state.feedKey = key;
          renderRoom();
          if (stick && scroll) scroll.scrollTop = scroll.scrollHeight;
        }
        return feed;
      })
      .catch(function () {
        return null;
      });
  }

  function isCleared(id) {
    return Boolean(state.cleared[id]);
  }

  function waitingLine(compact) {
    var line = el("div", "waiting" + (compact ? " center" : ""));
    line.appendChild(el("span", "waiting-dots", "•••"));
    line.appendChild(el("span", null, "다음 답변을 기다려요"));
    return line;
  }

  function counterpartBubble(name, text, when) {
    var row = el("div", "msg other " + agentKey(name));
    row.appendChild(el("div", "avatar", agentIcon(name)));
    var col = el("div", "col");
    col.appendChild(el("div", "name", agentName(name)));
    col.appendChild(el("div", "bubble", text));
    if (when) col.appendChild(el("div", "meta", timeLabel(when)));
    row.appendChild(col);
    return row;
  }

  function renderRoom() {
    var log = $("#room-log");
    if (!log) return;
    log.innerHTML = "";

    var visible = state.feed.filter(function (item) {
      return !isCleared(item.id);
    });

    if (!visible.length) {
      var empty = el("p", "empty");
      empty.innerHTML = state.feed.length
        ? "화면을 정리했어요.<br />‘되돌리기’로 다시 볼 수 있어요."
        : "아직 대화가 없어요.<br />아래에 회의 주제를 적어 보내면 4턴 회의가 시작돼요.";
      log.appendChild(empty);
      return;
    }

    visible.forEach(function (item) {
      var meeting = isMeeting(item);
      var turnIndex = Number(item.turn_index || 1);
      var maxTurns = Number(item.max_turns || 1);
      var who = answererOf(item);

      // 2턴 이후 중계문: 노란 말풍선 대신 가운데 한 줄 배지
      if (meeting && turnIndex >= 2) {
        var badge = el("div", "relay-badge");
        badge.appendChild(el("span", "relay-ico", "🤝"));
        badge.appendChild(
          el(
            "span",
            "relay-text",
            "회의 " + turnIndex + "/" + maxTurns + " · " + who + "에게 전달 중"
          )
        );
        log.appendChild(badge);
        if (item.reply) {
          log.appendChild(counterpartBubble(who, item.reply, item.replied_at));
        } else if (item.status === "pending") {
          log.appendChild(waitingLine(true));
        }
        return;
      }

      // 내 말풍선 (1회 질문이거나 회의 1턴)
      var mine = el("div", "msg me");
      var col = el("div", "col");
      if (meeting) col.appendChild(el("span", "meeting-tag", "회의 " + turnIndex + "/" + maxTurns));
      col.appendChild(el("div", "bubble", stripMeetingHeader(item.message)));
      col.appendChild(el("div", "meta", "나 · " + timeLabel(item.created_at)));
      mine.appendChild(col);
      log.appendChild(mine);

      if (item.reply) {
        log.appendChild(counterpartBubble(who, item.reply, item.replied_at));
      } else if (item.status === "pending") {
        log.appendChild(waitingLine(false));
      }
    });
  }

  function scrollRoomToBottom() {
    var scroll = $("#room-scroll");
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }

  function clearView() {
    // 화면에서만 정리: 서버 상태는 건드리지 않고 어떤 항목을 숨겼는지만 기억한다.
    var previous = Object.keys(state.cleared);
    var count = 0;
    state.feed.forEach(function (item) {
      if (!isCleared(item.id)) {
        state.cleared[item.id] = true;
        count += 1;
      }
    });
    if (!count) {
      toast("정리할 대화가 없어요");
      return;
    }
    state.undoStack.push(previous);
    if (state.undoStack.length > 20) state.undoStack.shift();
    persistCleared();
    renderRoom();
    updateUndoButton();
    toast("화면에서 " + count + "개만 정리했어요 (서버 기록은 그대로)");
  }

  function undoView() {
    if (!state.undoStack.length) return;
    var previous = state.undoStack.pop();
    state.cleared = Object.create(null);
    previous.forEach(function (id) {
      state.cleared[id] = true;
    });
    persistCleared();
    renderRoom();
    updateUndoButton();
    scrollRoomToBottom();
    toast("정리하기 전으로 되돌렸어요");
  }

  function updateUndoButton() {
    var button = $("#undo-view");
    if (button) button.disabled = !state.undoStack.length;
  }

  function persistCleared() {
    try {
      var ids = Object.keys(state.cleared).slice(-400);
      sessionStorage.setItem(K.cleared, JSON.stringify(ids));
    } catch (err) {
      /* ignore */
    }
  }

  function restoreCleared() {
    try {
      var raw = sessionStorage.getItem(K.cleared);
      if (!raw) return;
      var ids = JSON.parse(raw);
      if (!Array.isArray(ids)) return;
      ids.forEach(function (id) {
        state.cleared[id] = true;
      });
    } catch (err) {
      /* ignore */
    }
  }

  function sendRoom(event) {
    if (event) event.preventDefault();
    if (!state.session) return;
    var button = $("#room-send");
    if (button && button.disabled) return;
    var input = $("#room-input");
    var message = (input.value || "").trim();
    if (!message) {
      input.focus();
      return;
    }

    var meeting = state.mode === "meeting";
    setBusy(true, "#room-send");
    var ctxPromise = state.includeContext ? latestWorkspaceContext() : Promise.resolve(null);
    ctxPromise
      .then(function (ctx) {
        var body = { message: composeMessage(message, ctx) };
        if (meeting) {
          body.meeting_turns = state.turns;
        } else {
          body.target = state.roomTarget;
          body.source =
            state.roomTarget === PICKLE
              ? "pickle"
              : state.roomTarget === CLAUDE
                ? "claude"
                : "agent-room";
        }
        return api("/api/muse-chat/send", { method: "POST", body: body, timeout: SEND_TIMEOUT_MS });
      })
      .then(function () {
        input.value = "";
        // 새 대화는 항상 보이도록 정리 상태를 풀어 준다.
        state.cleared = Object.create(null);
        state.undoStack = [];
        persistCleared();
        updateUndoButton();
        return loadFeed();
      })
      .then(function () {
        scrollRoomToBottom();
        toast(meeting ? "자동 회의를 시작했어요 · " + state.turns + "턴" : "보냈어요");
        // 회의 다음 턴이 빨리 이어지는 경우를 위해 몇 차례 더 일찍 확인한다.
        setTimeout(function () {
          if (!document.hidden) loadFeed();
        }, 3000);
        setTimeout(function () {
          if (!document.hidden) loadFeed();
        }, 8000);
        setTimeout(function () {
          if (!document.hidden) loadFeed();
        }, 16000);
      })
      .catch(function (err) {
        toast("보내지 못했어요 · " + err.message);
      })
      .then(function () {
        setBusy(false, "#room-send");
      });
  }

  /* ───────────────────────── 전체 앱 연동 ───────────────────────── */

  function loadIncludeContext() {
    try {
      return localStorage.getItem(CTX_STORAGE_KEY) !== "0";
    } catch (err) {
      return true;
    }
  }

  function saveIncludeContext(on) {
    try {
      localStorage.setItem(CTX_STORAGE_KEY, on ? "1" : "0");
    } catch (err) {
      /* ignore */
    }
  }

  function applyIncludeContext(on, silent) {
    state.includeContext = Boolean(on);
    $$(".js-ctx-toggle").forEach(function (btn) {
      btn.textContent = state.includeContext ? "📂 전체 앱 연동 ON" : "📂 전체 앱 연동 OFF";
      btn.classList.toggle("is-on", state.includeContext);
      btn.setAttribute("aria-pressed", String(state.includeContext));
    });
    if (!silent) {
      toast(state.includeContext ? "📂 전체 앱 연동 ON" : "📂 전체 앱 연동 OFF");
    }
  }

  function toggleIncludeContext() {
    applyIncludeContext(!state.includeContext, true);
    saveIncludeContext(state.includeContext);
    toast(
      state.includeContext
        ? "📂 전체 앱 연동 ON — 최근 연동 현황을 함께 보내요"
        : "📂 전체 앱 연동 OFF — 주제만 보내요"
    );
  }

  // 미니앱이 보낼 때 메시지 뒤에 붙이는 워크스페이스 연동 현황 블록을
  // 피드에서 가장 최근 것 하나 꺼낸다 (PC 웹은 gog를 직접 돌릴 수 없다).
  function contextBlockFromItems(items) {
    if (!Array.isArray(items)) return null;
    for (var i = items.length - 1; i >= 0; i -= 1) {
      var item = items[i];
      var text = String((item && item.message) || "");
      var idx = text.indexOf(CONTEXT_MARKER);
      if (idx !== -1) {
        var block = text.slice(idx).trim();
        if (block.length > CONTEXT_MARKER.length) {
          return { text: block, at: item.created_at || null };
        }
      }
    }
    return null;
  }

  function latestWorkspaceContext() {
    var fromFeed = contextBlockFromItems(state.feed);
    if (fromFeed) return Promise.resolve(fromFeed);
    return api("/api/agent-chat/feed?limit=60", { timeout: 15000 })
      .then(function (data) {
        var feed = data.feed || [];
        if (!state.feed.length && feed.length) state.feed = feed;
        return contextBlockFromItems(feed);
      })
      .catch(function () {
        return null;
      });
  }

  function composeMessage(message, ctx) {
    var text = String(message || "");
    var block = ctx && ctx.text ? ctx.text : "";
    if (!block) return text.slice(0, MAX_SEND_CHARS);
    var full = text + "\n\n" + block;
    if (full.length <= MAX_SEND_CHARS) return full;
    var avail = MAX_SEND_CHARS - text.length - 2;
    if (avail >= 60) return text + "\n\n" + block.slice(0, avail);
    return full.slice(0, MAX_SEND_CHARS);
  }

  /* ───────────────────────── 대상 / 모드 / 턴 ───────────────────────── */

  function applyTarget(target, silent) {
    var name = agentName(target);
    state.deskTarget = name;
    state.roomTarget = name;
    $$("#desk-target .seg").forEach(function (button) {
      button.classList.toggle("is-active", button.dataset.target === name);
    });
    $$("#once-targets .pill").forEach(function (button) {
      button.classList.toggle("is-active", button.dataset.target === name);
    });
    if (!silent) syncHints();
  }

  function setMode(mode, silent) {
    state.mode = mode === "once" ? "once" : "meeting";
    $("#mode-once").classList.toggle("is-active", state.mode === "once");
    $("#mode-meeting").classList.toggle("is-active", state.mode === "meeting");
    $("#turn-pills").hidden = state.mode !== "meeting";
    $("#once-targets").hidden = state.mode !== "once";
    if (!silent) {
      try {
        sessionStorage.setItem(K.mode, state.mode);
      } catch (err) {
        /* ignore */
      }
      syncHints();
    }
  }

  function setTurns(turns, silent) {
    var value = Number(turns);
    if (TURN_CHOICES.indexOf(value) === -1) value = 4;
    state.turns = value;
    try {
      sessionStorage.setItem(K.turns, String(value));
    } catch (err) {
      /* ignore */
    }
    $$("#turn-pills .pill").forEach(function (button) {
      button.classList.toggle("is-active", Number(button.dataset.turns) === value);
    });
    if (!silent) syncHints();
  }

  function syncHints() {
    var roomInput = $("#room-input");
    var roomHint = $("#room-hint");
    if (state.mode === "meeting") {
      roomHint.textContent =
        "자동 회의 " + state.turns + "턴 · 뮤즈 → 클로드 → 피클 순으로 답해요";
      roomInput.placeholder = "회의 주제를 적어 주세요. 예: 이번 주 마감 정리";
    } else {
      roomHint.textContent = "한 번만 묻고 답을 받아요";
      roomInput.placeholder = state.roomTarget + "에게 한 가지만 물어보세요";
    }

    $("#desk-input").placeholder = state.deskTarget + "에게 한 가지만 물어보세요";
    $("#desk-hint").textContent =
      state.deskTarget === PICKLE
        ? "예: 피클, 오늘 남은 마감만 알려줘"
        : state.deskTarget === CLAUDE
          ? "예: 클로드, 이 메일 답장 초안 써줘"
          : "예: 오늘 남은 마감만 알려줘";
  }

  /* ───────────────────────── 이벤트 연결 ───────────────────────── */

  function bindEvents() {
    $("#tab-desk").addEventListener("click", function () {
      switchTab("desk");
    });
    $("#tab-room").addEventListener("click", function () {
      switchTab("room");
    });

    $("#desk-target").addEventListener("click", function (event) {
      var button = event.target.closest("[data-target]");
      if (!button) return;
      applyTarget(button.dataset.target);
    });

    $("#once-targets").addEventListener("click", function (event) {
      var button = event.target.closest("[data-target]");
      if (!button) return;
      applyTarget(button.dataset.target);
    });

    $("#mode-once").addEventListener("click", function () {
      setMode("once");
    });
    $("#mode-meeting").addEventListener("click", function () {
      setMode("meeting");
    });

    $("#turn-pills").addEventListener("click", function (event) {
      var button = event.target.closest("[data-turns]");
      if (!button) return;
      setTurns(button.dataset.turns);
    });

    $("#desk-form").addEventListener("submit", sendDesk);
    $("#room-form").addEventListener("submit", sendRoom);

    [$("#desk-input"), $("#room-input")].forEach(function (input) {
      input.addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          if (input === $("#desk-input")) sendDesk();
          else sendRoom();
        }
      });
    });

    $$(".js-ctx-toggle").forEach(function (button) {
      button.addEventListener("click", toggleIncludeContext);
    });

    $("#clear-view").addEventListener("click", clearView);
    $("#undo-view").addEventListener("click", undoView);
    $("#signout").addEventListener("click", signOut);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !state.session) return;
      if (state.tab === "desk") pollDeskReplies();
      else loadFeed();
    });
  }

  /* ───────────────────────── 시작 ───────────────────────── */

  function boot() {
    wakeRelay();
    // 기본값이 바뀐 세션(예전엔 비서실 지시 탭 + 1회 질문으로 열렸다)은 한 번만
    // 새 기본값(에이전트 채팅방 + 4턴 회의)으로 되돌린다.
    try {
      if (sessionStorage.getItem(K.defaultsVersion) !== DEFAULTS_VERSION) {
        sessionStorage.removeItem(K.tab);
        sessionStorage.removeItem(K.mode);
        sessionStorage.setItem(K.defaultsVersion, DEFAULTS_VERSION);
      }
    } catch (err) {
      /* ignore */
    }
    try {
      state.tab = sessionStorage.getItem(K.tab) === "desk" ? "desk" : "room";
    } catch (err) {
      state.tab = "room";
    }
    try {
      state.mode = sessionStorage.getItem(K.mode) === "once" ? "once" : "meeting";
    } catch (err) {
      state.mode = "meeting";
    }
    try {
      var savedTurns = Number(sessionStorage.getItem(K.turns));
      if (TURN_CHOICES.indexOf(savedTurns) !== -1) state.turns = savedTurns;
    } catch (err) {
      /* ignore */
    }
    state.includeContext = loadIncludeContext();
    applyIncludeContext(state.includeContext, true);

    restoreCleared();
    bindEvents();
    updateUndoButton();

    state.session = loadSession();
    if (state.session) {
      enterApp();
    } else {
      showLogin();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
