/* Marginalia - frontend logic (no build step needed) */
const $ = (id) => document.getElementById(id);
const state = {
  token: localStorage.getItem("token"),
  user: JSON.parse(localStorage.getItem("user") || "null"),
  docs: [],
  doc: null,
  chats: {},      // docId -> [{q, a, pages}]
  cards: [],
  order: [],      // card indexes in the current study order
  pos: 0,
  known: new Set(),
  mode: "login",
};

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.Authorization = "Bearer " + state.token;
  if (opts.json) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch("/api" + path, { ...opts, headers });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) {
    if (res.status === 401 && state.token) logout();
    let msg = data && data.detail;
    if (Array.isArray(msg)) msg = "Please check the details you entered.";
    throw new Error(msg || "Something went wrong. Please try again.");
  }
  return data;
}

/* ---------- auth ---------- */
function setMode(mode) {
  state.mode = mode;
  const signup = mode === "signup";
  $("tab-login").classList.toggle("active", !signup);
  $("tab-signup").classList.toggle("active", signup);
  $("tab-login").setAttribute("aria-selected", String(!signup));
  $("tab-signup").setAttribute("aria-selected", String(signup));
  $("name-field").hidden = !signup;
  $("auth-submit").textContent = signup ? "Create account" : "Log in";
  $("password").autocomplete = signup ? "new-password" : "current-password";
  $("auth-error").hidden = true;
}
$("tab-login").onclick = () => setMode("login");
$("tab-signup").onclick = () => setMode("signup");

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const err = $("auth-error");
  err.hidden = true;
  const email = $("email").value.trim();
  const password = $("password").value;
  const name = $("name").value.trim();
  if (!email || !password || (state.mode === "signup" && !name)) {
    err.textContent = state.mode === "signup" ? "Enter your name, email and password." : "Enter your email and password.";
    err.hidden = false;
    return;
  }
  $("auth-submit").disabled = true;
  try {
    const body = state.mode === "signup" ? { name, email, password } : { email, password };
    const data = await api("/auth/" + state.mode, { method: "POST", json: body });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem("token", data.token);
    localStorage.setItem("user", JSON.stringify(data.user));
    $("password").value = "";
    showApp();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    $("auth-submit").disabled = false;
  }
};

function logout() {
  localStorage.removeItem("token");
  localStorage.removeItem("user");
  Object.assign(state, { token: null, user: null, docs: [], doc: null, chats: {}, cards: [], order: [], pos: 0, known: new Set() });
  $("app-view").hidden = true;
  $("auth-view").hidden = false;
}
$("logout").onclick = logout;

async function showApp() {
  $("auth-view").hidden = true;
  $("app-view").hidden = false;
  $("user-name").textContent = state.user ? state.user.name : "";
  showDoc(null);
  await loadDocs();
}

/* ---------- documents ---------- */
async function loadDocs() {
  state.docs = await api("/documents");
  renderDocs();
}

function renderDocs() {
  const list = $("doc-list");
  list.innerHTML = "";
  $("doc-empty").hidden = state.docs.length > 0;
  for (const d of state.docs) {
    const li = document.createElement("li");
    li.className = "doc-item" + (state.doc && state.doc.id === d.id ? " active" : "");
    li.innerHTML = `<div style="min-width:0"><span class="doc-name"></span><span class="doc-pages"></span></div>
      <button class="doc-del" title="Delete this document" aria-label="Delete document">Delete</button>`;
    li.querySelector(".doc-name").textContent = d.filename;
    li.querySelector(".doc-pages").textContent = d.pages + (d.pages === 1 ? " page" : " pages");
    li.onclick = () => showDoc(d);
    li.querySelector(".doc-del").onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete "${d.filename}" and its flashcards?`)) return;
      try {
        await api("/documents/" + d.id, { method: "DELETE" });
        if (state.doc && state.doc.id === d.id) showDoc(null);
        await loadDocs();
      } catch (ex) { alert(ex.message); }
    };
    list.appendChild(li);
  }
}

async function uploadFile(file) {
  const status = $("upload-status");
  status.hidden = false;
  status.classList.remove("err");
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    status.textContent = "Only PDF files are supported.";
    status.classList.add("err");
    return;
  }
  status.textContent = "Reading and indexing your PDF. This can take a minute for long files...";
  const form = new FormData();
  form.append("file", file);
  try {
    const doc = await api("/documents", { method: "POST", body: form });
    status.textContent = "Ready. You can now ask questions about " + doc.filename + ".";
    await loadDocs();
    showDoc(state.docs.find((d) => d.id === doc.id));
  } catch (ex) {
    status.textContent = ex.message;
    status.classList.add("err");
  }
}
$("file-input").onchange = (e) => { if (e.target.files[0]) uploadFile(e.target.files[0]); e.target.value = ""; };
const dz = $("dropzone");
dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("drag"); };
dz.ondragleave = () => dz.classList.remove("drag");
dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove("drag"); if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]); };

async function showDoc(doc) {
  state.doc = doc;
  renderDocs();
  $("no-doc").hidden = !!doc;
  $("doc-view").hidden = !doc;
  if (!doc) return;
  $("doc-title").textContent = doc.filename;
  $("doc-meta").textContent = `${doc.pages} pages, ${doc.chunks} passages indexed`;
  renderChat();
  switchTab("ask");
  $("cards-status").hidden = true;
  try {
    const data = await api(`/documents/${doc.id}/flashcards`);
    startStudy(data.cards);
  } catch (_) { startStudy([]); }
}

/* ---------- tabs ---------- */
function switchTab(which) {
  const ask = which === "ask";
  $("panel-ask").hidden = !ask;
  $("panel-cards").hidden = ask;
  $("tab-ask").classList.toggle("active", ask);
  $("tab-cards").classList.toggle("active", !ask);
  $("tab-ask").setAttribute("aria-selected", String(ask));
  $("tab-cards").setAttribute("aria-selected", String(!ask));
}
$("tab-ask").onclick = () => switchTab("ask");
$("tab-cards").onclick = () => switchTab("cards");

/* ---------- Q&A ---------- */
// Small, safe Markdown renderer: text is HTML-escaped first, then only known
// patterns are turned into tags (headings, lists, tables, rules, bold, italic, code).
function formatAnswer(text) {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => s
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, "$1<em>$2</em>");
  const cells = (row) => row.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const lines = esc.split("\n");
  const out = [];
  let list = null; // "ul" | "ol"
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // table: header row followed by a |---|---| separator row
    if (line.startsWith("|") && /^\|?\s*:?-{2,}/.test((lines[i + 1] || "").trim())) {
      closeList();
      const head = cells(line);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) body.push(cells(lines[i++].trim()));
      i--;
      out.push('<div class="table-wrap"><table><thead><tr>' +
        head.map((h) => `<th>${inline(h)}</th>`).join("") + "</tr></thead><tbody>" +
        body.map((r) => "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") +
        "</tbody></table></div>");
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)/);
    const bullet = line.match(/^[-*\u2022]\s+(.*)/);
    const numbered = line.match(/^\d+[.)]\s+(.*)/);
    if (heading) {
      closeList();
      out.push(`<h4>${inline(heading[2])}</h4>`);
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      closeList();
      out.push("<hr>");
    } else if (bullet || numbered) {
      const type = bullet ? "ul" : "ol";
      if (list !== type) { closeList(); out.push(`<${type}>`); list = type; }
      out.push("<li>" + inline((bullet || numbered)[1]) + "</li>");
    } else if (line) {
      // indented continuation of a list item stays inside the list
      if (list && /^\s{2,}/.test(lines[i])) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, "<br>" + inline(line) + "</li>"); continue; }
      closeList();
      out.push("<p>" + inline(line) + "</p>");
    }
  }
  closeList();
  return out.join("");
}

function renderChat() {
  const chat = $("chat");
  const items = state.chats[state.doc.id] || [];
  chat.innerHTML = "";
  if (!items.length) {
    chat.innerHTML = '<p class="muted chat-empty">Ask something about this PDF, for example: "Summarise the main idea of chapter 1" or "What is the difference between X and Y?"</p>';
    return;
  }
  for (const m of items) {
    const q = document.createElement("div");
    q.className = "msg-q";
    q.textContent = m.q;
    const a = document.createElement("div");
    a.className = "msg-a";
    if (m.pending) {
      a.innerHTML = '<span class="msg-wait">Searching your PDF...</span>';
    } else if (m.error) {
      a.innerHTML = '<span class="error"></span>';
      a.firstChild.textContent = m.error;
    } else {
      a.innerHTML = formatAnswer(m.a) +
        (m.pages && m.pages.length ? `<div class="msg-src">Found on <b>${m.pages.length > 1 ? "pages" : "page"} ${m.pages.join(", ")}</b></div>` : "");
    }
    chat.append(q, a);
  }
  a_scroll();
}
function a_scroll() { $("chat").lastElementChild && $("chat").lastElementChild.scrollIntoView({ block: "nearest" }); }

$("ask-form").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("question").value.trim();
  if (!q || !state.doc) return;
  const id = state.doc.id;
  const entry = { q, pending: true };
  (state.chats[id] = state.chats[id] || []).push(entry);
  $("question").value = "";
  $("ask-btn").disabled = true;
  renderChat();
  try {
    const data = await api(`/documents/${id}/ask`, { method: "POST", json: { question: q } });
    Object.assign(entry, { a: data.answer, pages: data.pages, pending: false });
  } catch (ex) {
    Object.assign(entry, { error: ex.message, pending: false });
  } finally {
    $("ask-btn").disabled = false;
    if (state.doc && state.doc.id === id) renderChat();
  }
};
$("question").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("ask-form").requestSubmit(); }
};

/* ---------- flashcards ---------- */
function startStudy(cards) {
  state.cards = cards;
  state.order = cards.map((_, i) => i);
  state.pos = 0;
  state.known = new Set();
  $("cards-empty").hidden = cards.length > 0;
  $("study").hidden = cards.length === 0;
  if (cards.length) renderCard();
}

function renderCard() {
  const i = state.order[state.pos];
  const c = state.cards[i];
  $("flashcard").classList.remove("flipped");
  $("card-q").textContent = c.question;
  $("card-a").textContent = c.answer;
  $("card-pos").textContent = `Card ${state.pos + 1} of ${state.cards.length}`;
  $("card-known").textContent = `${state.known.size} marked as known`;
  $("progress-bar").style.width = (state.known.size / state.cards.length) * 100 + "%";
}
const go = (d) => {
  if (!state.cards.length) return;
  state.pos = (state.pos + d + state.cards.length) % state.cards.length;
  renderCard();
};
$("flashcard").onclick = () => $("flashcard").classList.toggle("flipped");
$("next").onclick = () => go(1);
$("prev").onclick = () => go(-1);
$("known").onclick = () => { state.known.add(state.order[state.pos]); go(1); };
$("again").onclick = () => { state.known.delete(state.order[state.pos]); go(1); };
$("reset-known").onclick = () => { state.known.clear(); renderCard(); };
$("shuffle").onclick = () => {
  for (let i = state.order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [state.order[i], state.order[j]] = [state.order[j], state.order[i]];
  }
  state.pos = 0;
  renderCard();
};
document.addEventListener("keydown", (e) => {
  if ($("panel-cards").hidden || $("study").hidden) return;
  if (["TEXTAREA", "INPUT", "SELECT"].includes(document.activeElement.tagName)) return;
  if (e.key === "ArrowRight") go(1);
  if (e.key === "ArrowLeft") go(-1);
});

$("gen-cards").onclick = async () => {
  if (!state.doc) return;
  const id = state.doc.id;
  const status = $("cards-status");
  status.hidden = false;
  status.classList.remove("err");
  status.textContent = "Writing flashcards from your PDF...";
  $("gen-cards").disabled = true;
  try {
    const data = await api(`/documents/${id}/flashcards`, {
      method: "POST", json: { count: Number($("card-count").value) },
    });
    if (state.doc && state.doc.id === id) startStudy(data.cards);
    status.textContent = `${data.cards.length} flashcards ready. Press a card to flip it.`;
  } catch (ex) {
    status.textContent = ex.message;
    status.classList.add("err");
  } finally {
    $("gen-cards").disabled = false;
  }
};

/* ---------- boot ---------- */
if (state.token) {
  showApp().catch(() => logout());
}
