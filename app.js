/* Brain — スマホ完結版 PWA
 *
 * サーバーなし。GitHubリポジトリを直接読み書きし、AIが要る処理は
 * 「依頼 (タスク)」としてリポジトリに置く。Claude Codeのクラウドセッション
 * (定期実行 or スマホから手動)がそれを処理してVaultに書き戻す。
 *
 * 鍛える・聴く は完全にローカルで動くため、電波がなくても使える。
 */
"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------------------------------------------------------------- リポジトリ内の配置
const P = {
  cards: "brain/cards.json",
  playlist: "brain/playlist.json",
  audioDir: "brain/audio",
  pending: "brain/tasks/pending",
  done: "brain/tasks/done",
  inbox: "vault/メモ/_inbox",
  vault: "vault/メモ",
  sessions: "vault/メモ/80_セッション",
  research: "vault/メモ/70_事例/リサーチ",
  newsDir: "brain/news",
  newsLatest: "brain/news/latest.json",
  newsFeedback: "brain/news/feedback",
  bookshelf: "brain/books/bookshelf.json",
  bookStatus: "brain/books/status.json",
  bookOwned: "brain/books/owned.json",
  signalsLatest: "brain/signals/latest.json",
  sigFeedback: "brain/signals/feedback.json",
  panelIndex: "brain/panel/results/index.json",
  panelDir: "brain/panel/results",
  practiceIndex: "brain/practice/index.json",
  drillLog: "brain/drill/log.json",
  intuSort: "brain/intuition/sort",
  intuNotes: "brain/intuition/notes",
};

// ---------------------------------------------------------------- ローカル保存 (IndexedDB)
const DB = (() => {
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open("brain-local", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("queue")) db.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
        if (!db.objectStoreNames.contains("audio")) db.createObjectStore("audio");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      let out;
      const req = fn(t.objectStore(store));
      if (req) req.onsuccess = () => (out = req.result);
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
    });
  }
  return {
    get: (k) => tx("kv", "readonly", (s) => s.get(k)),
    set: (k, v) => tx("kv", "readwrite", (s) => s.put(v, k)),
    qAdd: (item) => tx("queue", "readwrite", (s) => s.add(item)),
    qAll: () => tx("queue", "readonly", (s) => s.getAll()),
    qDel: (id) => tx("queue", "readwrite", (s) => s.delete(id)),
    audioGet: (k) => tx("audio", "readonly", (s) => s.get(k)),
    audioSet: (k, blob) => tx("audio", "readwrite", (s) => s.put(blob, k)),
    audioDel: (k) => tx("audio", "readwrite", (s) => s.delete(k)),
    audioKeys: () => tx("audio", "readonly", (s) => s.getAllKeys()),
  };
})();

// ---------------------------------------------------------------- 汎用
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function toast(msg, ms = 3400) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.hidden = true), ms);
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function fmtTime(iso) {
  return iso ? String(iso).replace("T", " ").slice(5, 16) : "";
}
const EMPTY = (m) => `<div class="empty">${esc(m)}</div>`;

// ---------------------------------------------------------------- 状態
let view = "news";
let captureKind = "input";
let learnStyle = "dialogue";
let speed = parseFloat(localStorage.getItem("brain_speed") || "1.2");
let playlist = [];
let pendingTaskCount = 0;

// ---------------------------------------------------------------- 起動
async function boot() {
  if (!GH.configured()) {
    $("#setup").hidden = false;
    return;
  }
  $("#setup").hidden = true;
  $("#app-header").hidden = false;
  $("#main").hidden = false;
  $("#tabbar").hidden = false;
  switchView(view);
  await loadLocalCaches();
  syncAll();
  handleSharedIntake();
}

// ---------------------------------------------------------------- 共有で届いたもの (Kindle ハイライト)
/** Service Worker が Cache に置いた共有データを取り出し、確認画面を出す */
async function handleSharedIntake() {
  const u = new URL(location.href);
  if (!u.searchParams.has("share")) return;
  history.replaceState(history.state, "", "./");
  let data = null;
  try {
    const c = await caches.open("brain-share");
    const r = await c.match("./share-pending");
    if (r) {
      data = await r.json();
      await c.delete("./share-pending");
    }
  } catch {}
  if (!data || !(data.text || "").trim()) return toast("共有された内容を受け取れませんでした。もう一度共有してください。", 5000);
  if (EX_MARK.test(data.text)) {
    switchView("think");
    return exPasteModal(null, data.text);
  }
  showKindleConfirm(data);
}

/** 共有テキスト/HTML から書名・著者・件数を推定して表示用にする (保存はワーカーが行う) */
function guessBook(data) {
  const t = data.text || "";
  let book, author, count;
  let expected = 0, lastLoc = "", hidden = false;
  if (data.format === "html") {
    const bt = t.match(/class="bookTitle"[^>]*>([^<]+)</);
    const au = t.match(/class="authors"[^>]*>([^<]+)</);
    book = bt ? bt[1].trim() : "";
    author = au ? au[1].trim() : "";
    count = (t.match(/class="noteText"/g) || []).length || 1;
  } else if (/のハイライト\s*\|\s*位置/.test(t)) {
    // ブラウザのノートブック (read.amazon.co.jp/notebook)をコピーしたもの。
    // 「メモ付きのKindle本:」の次が書名、その次が著者。見出し「N 個のハイライト | M 個のメモ」が総数。
    const lines = t.split("\n").map((s) => s.trim());
    const i = lines.findIndex((s) => /Kindle本[:：]$/.test(s));
    const after = i >= 0 ? lines.slice(i + 1).filter(Boolean) : [];
    book = after[0] && !/のハイライト|位置/.test(after[0]) ? after[0] : "";
    author = after[1] && !/注釈|のハイライト|位置/.test(after[1]) ? after[1] : "";
    // 同じ所を2回貼ることもあるので、位置の重複を除いて数える
    const locs = [...t.matchAll(/(ハイライト|メモ)\s*\|\s*位置[:：]\s*([\d,]+)/g)].map((m) => m[1] + m[2]);
    count = new Set(locs).size;
    const hl = t.match(/([\d,]+)\s*個のハイライト/);
    const memo = t.match(/([\d,]+)\s*個のメモ/);
    const num = (m) => (m ? parseInt(m[1].replace(/,/g, ""), 10) : 0);
    if (hl) expected = num(hl) + num(memo);
    const nums = [...t.matchAll(/位置[:：]\s*([\d,]+)/g)].map((m) => parseInt(m[1].replace(/,/g, ""), 10));
    lastLoc = nums.length ? Math.max(...nums).toLocaleString() : "";
    hidden = /エクスポートの制限/.test(t);
  } else {
    // Kindle アプリの共有: 「"引用" — 著者『書名』」や「…(書名)」、amazon リンクなど。取れなければ空のまま
    const m1 = t.match(/[『「]([^』」]{2,60})[』」]/);
    const m2 = t.match(/[—–-]\s*([^\n]{2,60})$/m);
    book = m1 ? m1[1] : "";
    author = "";
    if (!book && m2) book = m2[1].trim();
    count = Math.max(1, (t.match(/\n\s*\n/g) || []).length);
  }
  if (!book && data.title) book = data.title.trim();
  return { book, author, count, expected, lastLoc, hidden };
}

/** ノートブックの見出しの件数より実際に入っていた件数が少なければ、途中で切れたと知らせる */
function truncWarning(g) {
  if (!g.expected || g.count >= g.expected) return "";
  const why = g.hidden
    ? "Amazon 側で「エクスポートの制限」が出ているため、ページに出ていない分は取れません。"
    : "スマホのコピーや共有には文字数の上限があるため、途中から切れています。";
  const next = g.lastLoc
    ? `最後に入っていたのは「位置: ${esc(g.lastLoc)}」です。まず「端末にためる」を押してください。次に、ノートブックでその位置より後ろをコピーし、同じ書名でためてください。最後に、「引き出し」の「追加する」画面にある「まとめて依頼」で送ってください。`
    : "";
  return `<p class="hint warn-text">⚠ ハイライト${g.expected}件のうち、${g.count}件しか入っていません。${why}${g.hidden ? "" : next}</p>`;
}

function showKindleConfirm(data) {
  const g = guessBook(data);
  const preview = (data.format === "html" ? data.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") : data.text).slice(0, 240);
  $("#modal-title").textContent = "Kindleのハイライトを取り込む";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#modal-body").innerHTML = `
    <p class="hint">書名が違っていたら直してください。</p>
    <label class="fld"><span>書名</span><input id="kb-book" value="${esc(g.book)}" placeholder="書名"></label>
    <label class="fld"><span>著者 (任意)</span><input id="kb-author" value="${esc(g.author)}" placeholder="著者"></label>
    <div class="meta">${data.format === "html" ? "ノートブック (HTML)" : "共有された文章"} ・ ${g.expected ? `ハイライト${g.count}件 / 全${g.expected}件` : `ハイライト約${g.count}件`} ・ ${data.text.length.toLocaleString()}文字</div>
    ${truncWarning(g)}
    <div class="card"><div class="meta">${esc(preview)}…</div></div>
    <div class="btn-row">
      <button class="primary" data-action="kindle-send">AIに取り込みを依頼</button>
      ${data.format === "text" ? `<button class="ghost" data-action="kindle-stash">端末にためる</button>` : ""}
      <button class="ghost" data-action="modal-close">取り込まない</button>
    </div>
`;
  $("#modal").hidden = false;
  window._sharedKindle = data;
  // 続きの貼り付けは見出しが無く書名が取れないので、ためている本の名前を入れておく (分割して足すとき用)
  if (!g.book)
    basketGet().then((b) => {
      const keys = Object.keys(b);
      const inp = $("#kb-book");
      if (keys.length && inp && !inp.value) inp.value = keys[keys.length - 1];
    });
}

/** キーボードの貼り付けを通さず、クリップボードの中身を直接読む (キーボード側の文字数上限を避ける) */
async function readClipboardKindle() {
  let text;
  try {
    text = (await navigator.clipboard.readText()) || "";
  } catch {
    return toast("クリップボードを読めませんでした。読み取りの許可を求められたら「許可」を選んでください。", 5000);
  }
  if (!text.trim()) return toast("クリップボードが空です。ノートブックで全文を選んでコピーしてから、もう一度押してください。", 5000);
  showKindleConfirm({ format: "text", text, title: "", url: "", fileName: "", source: "clipboard" });
}

// ---- 読書バスケット (同じ本のハイライトを端末にためて一括依頼。電波不要)
async function basketGet() { return (await DB.get("kindleBasket")) || {}; }
async function basketAdd(book, author, text) {
  const b = await basketGet();
  const key = book || "書名不明";
  b[key] = b[key] || { author: author || "", items: [] };
  if (author && !b[key].author) b[key].author = author;
  if (!b[key].items.some((i) => i.text === text)) b[key].items.push({ text, at: new Date().toISOString() });
  await DB.set("kindleBasket", b);
  return b[key].items.length;
}
async function basketFlush(book) {
  const b = await basketGet();
  const e = b[book];
  if (!e || !e.items.length) return toast("端末にためたハイライトはありません。");
  const text = e.items.map((i) => i.text.trim()).join("\n\n---\n\n");
  delete b[book];
  await DB.set("kindleBasket", b);
  await createTask("kindle", book.slice(0, 40), { book, author: e.author || "", asin: "", text, format: "text", source: "basket", count: e.items.length });
}
async function renderBasket() {
  const el = $("#kindle-basket");
  if (!el) return;
  const b = await basketGet();
  const books = Object.keys(b).filter((k) => b[k].items.length);
  if (!books.length) return (el.innerHTML = "");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  el.innerHTML =
    `<h2>端末にためているKindleのハイライト</h2>` +
    books
      .map(
        (k) => `<div class="card">
        <div class="title">『${esc(k)}』 <span class="meta">${b[k].items.length}件${b[k].author ? " ・ " + esc(b[k].author) : ""}</span></div>
        <div class="meta">${esc(b[k].items[b[k].items.length - 1].text.slice(0, 80))}…</div>
        <div class="actions">
          <button class="primary" data-action="kindle-flush" data-book="${esc(k)}">まとめて依頼</button>
          <button class="warn" data-action="kindle-drop" data-book="${esc(k)}">端末から消す</button>
        </div></div>`
      )
      .join("");
}

async function loadLocalCaches() {
  playlist = (await DB.get("playlist")) || [];
  updatePendingBadge();
}

/** GitHubから最新を取得し、ローカルにも保存 */
async function syncAll() {
  await flushQueue();
  try {
    const pl = await GH.getJSON(P.playlist, []);
    playlist = Array.isArray(pl.data) ? pl.data : [];
    await DB.set("playlist", playlist);
    setNet(true);
  } catch {
    setNet(false);
  }
  await checkNewsBadge();
  updatePendingBadge();
  refresh();
  loadTaskState();
}

function setNet(ok) {
  $("#net-dot").className = "dot " + (ok ? "ok" : "err");
}

async function updatePendingBadge() {
  const q = (await DB.qAll()) || [];
  taskState.queue = q.length;
  const L = taskState.list;
  const count = (st) => L.filter((x) => x.st === st).length;
  const confirmN = count("awaiting_confirm");
  const parts = [
    confirmN && `確認待ち${confirmN}件`,
    pendingTaskCount && `処理中${pendingTaskCount}件`,
    count("approved") && `今夜実行予定${count("approved")}件`,
    taskState.errs.length && `エラー${taskState.errs.length}件`,
    q.length && `未送信${q.length}件`,
  ].filter(Boolean);
  const pill = $("#task-pill");
  pill.hidden = parts.length === 0;
  // 確認待ちは人が操作するまで進まないので、いちばん目立たせる
  pill.className = "task-pill " + (confirmN ? "tp-confirm" : taskState.errs.length ? "tp-err" : pendingTaskCount || q.length ? "tp-run" : "tp-idle");
  // 狭い画面では最も急ぐ1つだけを出す。全部は押すと開く一覧と、長押しの説明で見る
  $("#task-pill-text").textContent = parts[0] || "";
  pill.title = parts.join("、");
}

// ---------------------------------------------------------------- 送信キュー (オフライン対応)
/** 送信を試み、失敗したら必ず端末に退避する (データを絶対に失わない) */
async function queueOrRun(job) {
  try {
    await runJob(job);
    setNet(true);
    return true;
  } catch (e) {
    const offline = e instanceof GH.GHError && e.status === 0;
    await DB.qAdd({ ...job, attempts: 0, lastError: e.message });
    if (offline) setNet(false);
    updatePendingBadge();
    toast(
      offline
        ? "電波がないため、端末に保存しました。電波が戻ったときに自動で送ります。"
        : "送信できませんでした (" + e.message + ")。端末に保存したので、後で自動で送り直します。",
      5000
    );
    return false;
  }
}

async function runJob(job) {
  if (job.kind === "putFile") await GH.putFile(job.path, job.text, job.message);
  else if (job.kind === "cardsSync") await pushCards(job.answers);
  else if (job.kind === "bookStatus") await pushBookStatus(job);
  else if (job.kind === "sigFeedback") await pushSigFeedback(job);
  else if (job.kind === "drillLog") await pushDrillLog(job);
}

const MAX_ATTEMPTS = 20;

async function flushQueue() {
  const items = (await DB.qAll()) || [];
  for (const it of items) {
    try {
      await runJob(it);
      await DB.qDel(it.id);
    } catch (e) {
      if (e instanceof GH.GHError && e.status === 0) return; // まだオフライン。順序を保つため中断
      const attempts = (it.attempts || 0) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await DB.qDel(it.id);
        toast("何度送っても失敗したため、送信を中止した項目があります: " + (it.path || it.kind), 6000);
      } else {
        // id を項目ごと外して入れ直す。値が undefined の id が残っていると、IndexedDB は新しい番号を振らずにエラーを出す
        const { id, ...rest } = it;
        await DB.qAdd({ ...rest, attempts, lastError: e.message });
        await DB.qDel(id);
      }
      return; // 認証エラー等は他も失敗するので今回は打ち切り
    }
  }
  updatePendingBadge();
}

// ---------------------------------------------------------------- タスク (AI依頼)
const WORKER_PROMPT = `brain/WORKER.md に従って、brain/tasks/pending/ の未処理の依頼をすべて処理してください。

処理が終わったら、何をどこに保存したかを簡潔に報告してください。`;

/** 溜まった依頼をClaude Codeで実行させる (指示文をコピーしてClaudeを開く) */
async function runWorker() {
  try {
    await navigator.clipboard.writeText(WORKER_PROMPT);
    toast("指示文をコピーしました。ClaudeアプリのCodeタブに貼り付けて送信してください。", 6000);
    setTimeout(() => window.open("https://claude.ai/code", "_blank", "noopener"), 500);
  } catch {
    $("#modal-title").textContent = "この文をClaudeに送ってください";
    $("#modal-body").innerHTML = `<p class="hint">ClaudeアプリのCodeタブでリポジトリ Thinking を選び、下の文を送ってください。</p>
      <textarea rows="6" readonly>${esc(WORKER_PROMPT)}</textarea>`;
    $("#modal").hidden = false;
  }
}

async function createTask(type, title, payload, opts = {}) {
  const id = `${stamp()}_${type}`;
  const task = { id, type, title, payload, created: new Date().toISOString(), status: "pending" };
  const ok = await queueOrRun({
    kind: "putFile",
    path: `${P.pending}/${id}.json`,
    text: JSON.stringify(task, null, 1),
    message: `brain: 依頼 ${type} — ${title}`.slice(0, 70),
  });
  if (ok) loadTaskState();
  else task.queued = true; // 送れず端末にためた (queueOrRun が知らせ済み)
  if (ok && opts.stay) return task;
  if (ok) {
    switchView("explore");
    toast(opts.msg || "依頼を受け付けました。進み具合は画面上の表示を押すと見られます。", 5000);
  }
  refresh();
  return task;
}

// ---------------------------------------------------------------- タブ
// タブは 知る / 調べる / 引き出し / 考える の4つ。
// 記す (引き出しに入れる)と聴く (音声)は引き出しの中の画面、判断の練習は考えるの中の画面。
const VIEW_PARENT = { capture: "drawer", learn: "drawer", drill: "think" };
function switchView(v) {
  recShowing = "";
  if (view === "drill" && v !== "drill") drillFlush(); // 練習の画面を離れるときに、解いた記録を送る
  view = v;
  // 引き出しは全画面。ヘッダーだけ隠し、下のタブは出したままにする
  document.body.classList.toggle("dr-immersive", v === "drawer");
  const tab = VIEW_PARENT[v] || v;
  $$("#tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.view === tab));
  $$(".view").forEach((el) => (el.hidden = el.id !== "view-" + v));
  navPush();
  refresh();
}
$$("#tabbar button").forEach((b) => b.addEventListener("click", () => {
  // 引き出しの中やノートを見ているときに「引き出し」をもう一度押すと、ノートを閉じて引き出しの一覧に戻る
  if (b.dataset.view === "drawer" && (VIEW_PARENT[view] || view) === "drawer") {
    noteBack.length = 0;
    $("#modal").hidden = true;
    if (!$("#rv").hidden) closeViewer();
    Object.assign(drawerAt, { d: null, b: null, c: null });
    for (const k of Object.keys(drawerScroll)) delete drawerScroll[k];
  }
  switchView(b.dataset.view);
}));

async function refresh() {
  try {
    if (view === "news") await renderKnow();
    else if (view === "capture") await renderCapture();
    else if (view === "learn") await renderLearn();
    else if (view === "think") await renderThink();
    else if (view === "drill") drillDraw();
    else if (view === "drawer") await renderDrawer({ reload: true });
    else if (view === "explore") await renderExploreAll();
  } catch {}
}

// 調べるの中の面: 深掘り / パネル
let exploreSub = "research";
function setExploreSub(sub) {
  exploreSub = sub === "panel" ? "panel" : "research";
  $$("#explore-seg button").forEach((b) => b.classList.toggle("active", b.dataset.ex === exploreSub));
  $("#explore-research").hidden = exploreSub !== "research";
  $("#explore-panel").hidden = exploreSub !== "panel";
}
async function renderExploreAll() {
  setExploreSub(exploreSub);
  if (exploreSub === "panel") await renderPanel();
  else await renderExplore();
}

/** 知るから「調べる」へ問いを渡す。すぐ依頼せず、問いを入れた状態で開いて手直しできるようにする */
function goResearch(question) {
  $("#modal").hidden = true;
  exploreSub = "research";
  switchView("explore");
  const q = $("#research-q");
  q.value = question;
  window.scrollTo(0, 0);
  q.focus();
  toast("問いを入力欄に入れました。必要なら書き直してから依頼してください。", 4000);
}


// ---------------------------------------------------------------- 知る (ニュース)
let newsData = null;      // 表示中の日のデータ
let newsDay = null;       // null=latest.json、"YYYY-MM-DD"=その日
let newsDays = null;      // brain/news にある日付の一覧 (降順)

const NEWS_SEEN_KEY = "brain.news.lastSeen";
const NEWS_READ_KEY = "brain.news.read"; // 開いた記事の id。端末ごとに持つ
const NEWS_READ_MAX = 3000;
const NEWS_SHOW = 30; // 一覧に最初に出す件数。残りは「残り N 件を見る」で開く
const NEWS_STALE_MS = 10 * 60 * 1000; // AI の記事は日中も1時間ごとに足されるので、10分たったら読み直す
let newsLoadedAt = 0;
let newsShowAll = false;

/** その日のデータの版。日付と、日中に足した記事のいちばん新しい時刻 (added_at) を並べたもの */
function newsStamp(d) {
  const added = (d.items || []).map((x) => x.added_at || "").sort().pop() || "";
  return d.date + (added ? " " + added : "");
}

async function loadNews(force) {
  if (newsData && !force && Date.now() - newsLoadedAt < NEWS_STALE_MS) return newsData;
  const path = newsDay ? P.newsDir + "/" + newsDay + ".json" : P.newsLatest;
  const { data } = await GH.getJSON(path, null);
  if (!newsData || !data || newsData.date !== data.date) newsShowAll = false;
  newsData = data;
  newsLoadedAt = Date.now();
  if (data && data.date && !newsDay) {
    try { localStorage.setItem(NEWS_SEEN_KEY, newsStamp(data)); } catch {}
    const b = $("#news-badge"); if (b) b.hidden = true;
  }
  return data;
}

/** まだ開いていない日のニュースか、開いたあとに足された記事があればバッジを出す */
async function checkNewsBadge() {
  try {
    const { data } = await GH.getJSON(P.newsLatest, null);
    if (!data || !data.date) return;
    let seen = null;
    try { seen = localStorage.getItem(NEWS_SEEN_KEY); } catch {}
    const b = $("#news-badge");
    if (b) { b.textContent = "新着"; b.hidden = seen === newsStamp(data); }
  } catch {}
}

const newsRead = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(NEWS_READ_KEY) || "[]")); } catch { return new Set(); }
})();

/** 開いた記事から未読の印を外す。一覧の並びは次に描くときまで変えない (押した行が動かないように) */
function markNewsRead(id) {
  if (!id || newsRead.has(id)) return;
  newsRead.add(id);
  try { localStorage.setItem(NEWS_READ_KEY, JSON.stringify([...newsRead].slice(-NEWS_READ_MAX))); } catch {}
  for (const el of $$("#news-list .np")) {
    if (el.dataset.id !== id) continue;
    el.classList.remove("np-unread");
    const tag = el.querySelector(".np-new");
    if (tag) tag.hidden = true;
  }
}

async function renderNews() {
  const list = $("#news-list");
  const dateEl = $("#news-date");
  const report = $("#news-report");
  if (!newsData) list.innerHTML = '<div class="card"><div class="meta">読み込み中…</div></div>';

  let d;
  try {
    d = await loadNews(false);
  } catch (e) {
    list.innerHTML = '<div class="card"><div class="title">読み込めませんでした</div><div class="meta">' + esc(e.message) + "</div></div>";
    return;
  }

  if (!d || !Array.isArray(d.items)) {
    dateEl.textContent = "";
    list.innerHTML =
      '<div class="card"><div class="title">まだニュースはありません</div>' +
      '<div class="meta">ニュースは毎朝5時に自動で作られます。まだ1回も作られていないか、作成に失敗しています。</div></div>';
    report.innerHTML = "";
    return;
  }

  dateEl.textContent = d.date || "";
  // 興味なしに仕分けた記事は一覧から外す
  const items = d.items
    .filter((it) => sortOf(it.id) !== "no")
    .map((it, i) => [it, i])
    .sort((a, b) => (NEWS_ORDER[a[0].kind] ?? 9) - (NEWS_ORDER[b[0].kind] ?? 9) || a[1] - b[1])
    .map((x) => x[0]);
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認、2026-12-20 に「新着」と「残り N 件」を足して再確認)
  list.innerHTML = items.length
    ? newsListHtml(items)
    : '<div class="card"><div class="meta">この日の記事はありません。</div></div>';
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は数値・固定文字
  $("#news-sort").innerHTML = sortBarHtml();

  // 取得レポート (取れなかったものを隠さない)
  const fr = d.fetch_report || {};
  const warns = fr.warnings || [];
  const failed = fr.sources_failed || [];
  const nOk = (fr.sources_ok || []).length;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  report.innerHTML =
    warns.length || failed.length
      ? '<details class="np-report"><summary>記事の取得元' + (nOk + failed.length) + "か所のうち、" + failed.length +
        "か所で取得に失敗しました</summary>" +
        warns.map((w) => '<div class="np-report-line">' + esc(w) + "</div>").join("") +
        failed.map((f) => '<div class="np-report-line">✕ ' + esc(f.id || "") + " — " + esc(f.reason || "") + "</div>").join("") +
        "</details>"
      : nOk
      ? '<div class="np-report-ok">記事の取得元' + nOk + "か所すべてから取得しました</div>"
      : "";
}

/** 面 (セクション)の定義。新聞の紙面にあたる */
function newsSection(it) {
  // 日中に足した記事 (added_at がある) のうち、まだ開いていないものは先頭の「新着」にまとめる
  if (it.added_at && !newsRead.has(it.id)) return { key: "new", label: "新着", color: "var(--accent)" };
  if (it.kind === "foresight") return { key: "fore", label: "将来予測", color: "var(--violet)" };
  if (it.kind === "serendipity") return { key: "ser", label: "隣接分野", color: "var(--amber)" };
  // AI は、登録した人物の記事も含めて1つの欄にまとめる (ラボの発表と、それをどう使うかを並べて読めるように)
  if (it.theme === "ai") return { key: "ai", label: "AI", color: "var(--cat-ai)" };
  if (it.author) return { key: "who", label: "登録した発信元", color: "var(--accent)" };
  if (it.theme === "golf") return { key: "golf", label: "ゴルフ", color: "var(--ok)" };
  if (it.theme === "entertainment") return { key: "ent", label: "エンタメ", color: "var(--cat-ent)" };
  return { key: "etc", label: "その他", color: "var(--text-3)" };
}

const NEWS_SECTION_ORDER = ["new", "fore", "ai", "who", "golf", "ent", "etc", "ser"];

/** 一覧は見出しのみ。本文はタップしてモーダルで読む */
function newsListHtml(items) {
  const groups = new Map();
  for (const it of items) {
    const sec = newsSection(it);
    if (!groups.has(sec.key)) groups.set(sec.key, { sec, list: [] });
    groups.get(sec.key).list.push(it);
  }
  // 「新着」は足された時刻の新しい順
  if (groups.has("new")) groups.get("new").list.sort((a, b) => String(b.added_at).localeCompare(String(a.added_at)));
  // 面の順に並べ、先頭から NEWS_SHOW 件までを出す。面の見出しの件数は、その面の全件
  let left = newsShowAll ? Infinity : NEWS_SHOW;
  let hidden = 0;
  const html = NEWS_SECTION_ORDER.filter((k) => groups.has(k))
    .map((k) => {
      const { sec, list } = groups.get(k);
      const shown = list.slice(0, Math.max(0, left));
      left -= shown.length;
      hidden += list.length - shown.length;
      if (!shown.length) return "";
      return (
        '<div class="np-sec" style="--np-c:' + sec.color + '">' +
        '<span class="np-sec-name">' + esc(sec.label) + "</span>" +
        '<span class="np-sec-n">' + list.length + "件</span></div>" +
        shown.map(newsRow).join("")
      );
    })
    .join("");
  return html + (hidden ? '<button class="np-more" data-action="news-more">残り' + hidden + "件を見る</button>" : "");
}

function newsRow(it) {
  const by = [it.author, it.source].filter(Boolean)[0] || "";
  const flag =
    it.confidence && it.confidence !== "high"
      ? '<span class="np-flag">' + (it.confidence === "low" ? "確度 低" : "確度 中") + "</span>"
      : "";
  const unread = it.id && !newsRead.has(it.id);
  const tag = { yes: "興味あり", later: "後で" }[sortOf(it.id)];
  return (
    '<article class="np' + (unread ? " np-unread" : "") + '" data-action="news-detail" data-id="' + esc(it.id || "") + '">' +
    '<h3 class="np-head">' + esc(it.headline || it.title || "") + "</h3>" +
    '<div class="np-by">' + (unread ? '<span class="np-new">未読</span>' : "") + (tag ? '<span class="np-sort">' + tag + "</span>" : "") + esc(by) + flag + "</div>" +
    "</article>"
  );
}

const NEWS_ORDER = { foresight: -1, watch: 0, theme: 1, serendipity: 2 };

/** 記事の全文をモーダルで開く (新聞の本記にあたる) */
function newsDetail(id) {
  const it = newsItem(id);
  if (!it) return;
  markNewsRead(id);
  const c = newsSection(it);
  const url = it.primary_url || it.url || "";
  const meta = [it.source, it.author, it.published].filter(Boolean).map(esc).join(" · ");
  const conf = { high: "確度 高", medium: "確度 中", low: "確度 低" }[it.confidence] || "";
  const order = newsOrder();
  const pos = order.indexOf(id);
  $("#modal-title").textContent = pos >= 0 && order.length > 1 ? `${c.label} (${order.length}件中${pos + 1}件目)` : c.label;
  // 読む順番: 題 → 発信元 → いちばん大事な点 → 要約 → 関係する考え方 → (畳む) 原文の情報 (デザインレビュー③)
  const orig = it.headline && it.title && it.headline !== it.title ? it.title : "";
  const why =
    (conf ? "<p><b>" + conf + "</b>" + (it.tier ? "・tier" + esc(String(it.tier)) : "") + "。" + esc(it.confidence_reason || "") + "</p>" : "") +
    ((it.also_reported_by || []).length ? "<p>同じ件を報じた媒体: " + esc(it.also_reported_by.join("、")) + "</p>" : "");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-12-14 に全件確認)
  $("#modal-body").innerHTML =
    '<article class="nd" data-news-id="' + esc(id) + '">' +
    '<h3 class="nd-title" style="--np-c:' + c.color + '">' + esc(it.headline || it.title || "") + "</h3>" +
    '<div class="nd-meta">' + meta + (conf ? '<span class="nd-conf">' + conf + "</span>" : "") + "</div>" +
    (it.injection_alert
      ? '<div class="news-alert">⚠️ 記事にAIへの指示らしき文が埋め込まれていました: ' + esc(it.injection_alert) + "</div>"
      : "") +
    (it.message ? newsReasonHtml(it) : newsOldBodyHtml(it)) +
    (it.whats_new ? '<div class="nd-sub"><b>従来の見方との違い</b><p>' + esc(it.whats_new) + "</p></div>" : "") +
    ((it.frames || []).length || it.bridge
      ? '<div class="nd-frames">' + framesHtml(it.frames) + (it.bridge ? '<p class="nd-bridge">' + esc(it.bridge) + "</p>" : "") + "</div>"
      : "") +
    (orig || why || (it.outline || []).length
      ? '<details class="nd-more"><summary>原文の情報</summary>' +
        (orig ? '<p class="nd-orig">原文の題: ' + esc(orig) + "</p>" : "") +
        why +
        outlineHtml(it) +
        "</details>"
      : "") +
    '<div class="nd-actions">' +
    '<button class="ghost" data-action="news-deep" data-id="' + esc(it.id || "") + '" aria-expanded="false">リサーチする</button>' +
    '<button class="primary" data-action="ex-start" data-k="news" data-id="' + esc(it.id || "") + '">説明の練習</button>' +
    "</div>" +
    '<div class="nd-rs" hidden>' +
    NEWS_RS_CHOICES.map(([k, label]) => '<button class="ghost" data-action="news-rs" data-k="' + k + '" data-id="' + esc(it.id || "") + '">' + label + "</button>").join("") +
    "</div>" +
    '<div class="nd-links">' +
    (safeUrl(url) ? '<a href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener noreferrer">元の記事を開く</a>' : "") +
    '<button class="text-btn nd-hide" data-action="news-hide" data-id="' + esc(it.id || "") + '">関心がない</button>' +
    "</div></article>";
  $("#modal").hidden = false;
  $("#modal-body").scrollTop = 0; // 前に開いた画面のスクロール位置を引き継がず、題から読ませる
}

/** 2026-12-20 より前の形: 示唆 (so_what) と3行の要約 */
function newsOldBodyHtml(it) {
  return (
    (it.so_what ? '<p class="nd-key">' + esc(it.so_what) + "</p>" : "") +
    '<div class="nd-body">' + (it.summary || []).map((x) => "<p>" + esc(x) + "</p>").join("") + "</div>"
  );
}

/** 新しい形: 太字のメッセージと論拠の箇条書き (記事の事実) の下に、記事に無い推論を出す。
 *  why = なぜ起きたかの推論 (記事に理由があれば空)、hypotheses = ここから言えることの仮説 (出典: Thinking の brain/NEWS.md)。
 *  2026-12-20 の途中の形 (implication と *_basis) も読めるようにしておく。
 *  仮説の根拠と外れる条件 (reasons・refuted_if) は出さない。仮説は記事から言えないことで、根拠の欄は文字数を増やすだけだった (本人と決めた 2026-12-20)
 *  メッセージは文ごとに分け、文と文の間を1行の中の改行より広く空ける */
function sentences(text) {
  return String(text || "").split(/(?<=[。！？])/).map((s) => s.trim()).filter(Boolean);
}

function newsReasonHtml(it) {
  const id = esc(it.id || "");
  const box = (label, badge, body) =>
    '<div class="nd-wh"><b>' + label + '</b><span class="nd-guess">' + badge + "</span>" + body + "</div>";
  const hyps = (Array.isArray(it.hypotheses) ? it.hypotheses : []).filter((h) => h && h.claim);
  const hypHtml = hyps
    .map(
      (h, i) =>
        '<div class="nd-hypo">' +
        "<p>" + sentences(h.claim).map((x) => '<span class="nd-s">' + esc(x) + "</span>").join("") + "</p>" +
        '<button class="text-btn nd-hyp" data-action="news-rs" data-k="hyp" data-i="' + i + '" data-id="' + id + '">この仮説を調べる</button>' +
        "</div>"
    )
    .join("");
  return (
    '<p class="nd-key">' + sentences(it.message).map((s) => '<span class="nd-s">' + esc(s) + "</span>").join("") + "</p>" +
    '<ul class="nd-points">' + (it.summary || []).map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul>" +
    (it.why ? box("なぜ起きたか", it.why_basis === "article" ? "記事" : "推論", "<p>" + esc(it.why) + "</p>") : "") +
    (hypHtml ? box("ここから言えること", "仮説", hypHtml) : "") +
    (!hypHtml && it.implication ? box("ここから言えること", it.implication_basis === "article" ? "記事" : "推論", "<p>" + esc(it.implication) + "</p>") : "")
  );
}

/** 「リサーチする」で選べる調べ方。押すと、問いを調べる画面の入力欄に入れる (送る前に書き直せる) */
const NEWS_RS_CHOICES = [
  ["why", "なぜ起きたかを調べる"],
  ["hyp", "ここから言えることを調べる"],
  ["detail", "記事の中身をくわしく調べる"],
  ["free", "自分で問いを書く"],
];

function newsResearchQuestion(it, kind, index) {
  const src = "「" + (it.headline || it.title || "") + "」(出典: " + (it.source || "") + " " + (it.primary_url || it.url || "") + ")";
  const hyps = (Array.isArray(it.hypotheses) ? it.hypotheses : []).filter((h) => h && h.claim);
  if (kind === "why")
    return src + "について、なぜ起きたのかを調べてほしい。背景、当事者の意図と目的、きっかけになった出来事を、事実と推測を分けて示してほしい。" +
      (it.why ? "いまの推論: " + it.why : "");
  if (kind === "hyp" && index != null && hyps[index]) {
    const h = hyps[index];
    return "次の仮説が正しいかを調べてほしい。仮説: " + h.claim +
      " 元の記事: " + src + "。当たる証拠と外れる証拠の両方を示してほしい。";
  }
  if (kind === "hyp")
    return src + "から何が言えるかを調べてほしい。ほかの業界や分野にも当てはまるか、次に誰が何をしそうかを、似た前例と反証を含めて示してほしい。" +
      (hyps.length ? "いまの仮説: " + hyps.map((h) => h.claim).join(" / ") : it.implication ? "いまの推論: " + it.implication : "");
  if (kind === "detail")
    return src + "の中身をくわしく調べてほしい。何が発表されたか、数字と条件、関係者の反応を示してほしい。";
  return src + "について、";
}

/** 原文の構成 (節ごとの要点)。無い記事 (古い日・本文を読めなかった記事)は何も出さない */
function outlineHtml(it) {
  const secs = Array.isArray(it.outline) ? it.outline.filter((s) => s && (s.heading || (s.points || []).length)) : [];
  if (!secs.length) return "";
  return (
    '<details class="news-outline"><summary>原文の構成</summary>' +
    secs
      .map(
        (s) =>
          '<div class="news-outline-sec"><b>' + esc(s.heading || "") + "</b>" +
          (Array.isArray(s.points) ? "<ul>" + s.points.map((p) => "<li>" + esc(p) + "</li>").join("") + "</ul>" : "") +
          "</div>"
      )
      .join("") +
    (it.outline_partial ? '<div class="news-outline-note">途中までしか読めなかったため、読めた部分の構成です。</div>' : "") +
    "</details>"
  );
}

/** 記事の並び。一覧に出ている順にする。一覧が無いとき (別の画面から開いたとき) はデータの順 */
function newsOrder() {
  const shown = $$("#news-list [data-action='news-detail'][data-id]").map((el) => el.dataset.id).filter(Boolean);
  return shown.length ? shown : ((newsData && newsData.items) || []).map((x) => x.id).filter(Boolean);
}

/** 開いている記事から、前 (step = -1) か次 (step = 1) の記事に移る。端では知らせて止まる */
function newsStep(id, step) {
  const order = newsOrder();
  const i = order.indexOf(id);
  const next = i < 0 ? null : order[i + step];
  if (!next) return toast(step > 0 ? "これが最後の記事です。" : "これが最初の記事です。", 1800);
  newsDetail(next);
  const body = $("#modal-body");
  body.scrollTop = 0;
  body.classList.remove("swipe-l", "swipe-r");
  void body.offsetWidth; // アニメーションをやり直す
  body.classList.add(step > 0 ? "swipe-l" : "swipe-r");
}

function newsItem(id) {
  return ((newsData && newsData.items) || []).find((x) => x.id === id);
}

async function newsFeedback(it, action, extra) {
  await queueOrRun({
    kind: "putFile",
    // 仕分けでは1秒に何件も送るので、記事の id も名前に入れて、同じ名前のファイルにならないようにする
    path: P.newsFeedback + "/" + stamp() + "_" + action + "_" + String(it.id || "").replace(/[^\w-]/g, "").slice(0, 32) + ".json",
    text: JSON.stringify(
      {
        item_id: it.id,
        action,
        theme: it.theme || null,
        source: it.source || null,
        date: (newsData && newsData.date) || null,
        created: new Date().toISOString(),
        ...(extra || {}),
      },
      null,
      1
    ),
    message: "brain-news: feedback " + action,
  });
}

// ---------------------------------------------------------------- 直観の練習 (ニュースの仕分けと、感覚を言葉にする)
// 仕分けは3段階。興味あり: ニュースを作る側に more を送る。後で: 何も送らない。興味なし: hide を送り、一覧から外す。
// 感覚を言葉にするのは、興味ありの記事から1日1本、5分。その間は調べない。調べる前の感覚を、直観として残すため
// 送るのは1つ前の仕分けまで。最後の1件は「1つ前に戻る」で取り消せるように、次を押すか閉じるまで手元に置く
const SORT_KEY = "brain.news.sort"; // { <記事id>: { v: "yes"|"later"|"no", r: 理由, d: ニュースの日付 } }。端末ごとに持つ
const SORT_MAX = 3000;
const SORT_REASONS = ["業界が遠い", "もう知っている", "話が小さい", "見出しで足りる"];
const INTU_DONE_KEY = "brain.intuition.done"; // 感覚を言葉にした記事の id
const INTU_DAY_KEY = "brain.intuition.day"; // 最後に感覚を言葉にした日。1日1本なので、書いた日はボタンを出さない
const INTU_SEC = 300;
const INTU_Q = "あなたが記事の会社や組織の最高責任者なら、どう感じますか。";
const INTU_HINTS = ["どこが変か", "前にも見た形か", "なぜそう感じたか", "このあと何が起きそうか"];
const INTU_CONF = [["high", "自信 高"], ["mid", "自信 中"], ["low", "自信 低"]];

const newsSort = (() => {
  try { return JSON.parse(localStorage.getItem(SORT_KEY) || "{}") || {}; } catch { return {}; }
})();
const intuDone = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(INTU_DONE_KEY) || "[]")); } catch { return new Set(); }
})();
let sortRun = null; // { ids, i, log: [{ id, v, reason }], sent }
let sortSend = Promise.resolve(); // 送信を1件ずつ順に行う (同じリポジトリへの同時の書き込みは衝突する)
let intu = null; // { id, start, first, conf, locked, firstSec, notes }
let intuTimer = 0;

function saveNewsSort() {
  const ids = Object.keys(newsSort);
  for (const id of ids.slice(0, Math.max(0, ids.length - SORT_MAX))) delete newsSort[id];
  try { localStorage.setItem(SORT_KEY, JSON.stringify(newsSort)); } catch {}
}
const sortOf = (id) => (newsSort[id] || {}).v || "";

/** 仕分けていない記事。一覧の順に並べ、一覧に出ていない記事 (残り N 件) は後ろに付ける */
function sortTargets() {
  const all = ((newsData && newsData.items) || []).map((x) => x.id).filter(Boolean);
  return [...new Set([...newsOrder(), ...all])].filter((id) => !sortOf(id) && newsItem(id));
}

/** 一覧の上のボタンは1つだけ。仕分けていない記事があれば仕分け、無ければ感覚を言葉にする記事を選ぶ */
function sortBarHtml() {
  const n = sortTargets().length;
  if (n) return '<button class="primary" data-action="sort-start">仕分ける (' + n + "件)</button>";
  let day = "";
  try { day = localStorage.getItem(INTU_DAY_KEY) || ""; } catch {}
  return intuTargets().length && day !== today() ? '<button class="primary" data-action="sort-summary">感覚を言葉にする</button>' : "";
}

/** 興味ありに仕分け、まだ言葉にしていない記事 */
function intuTargets() {
  return ((newsData && newsData.items) || []).filter((it) => sortOf(it.id) === "yes" && !intuDone.has(it.id));
}

function sortStart() {
  const ids = sortTargets();
  if (!ids.length) return sortSummary();
  sortRun = { ids, i: 0, log: [], sent: 0 };
  sortDraw();
  $("#modal").hidden = false;
}

function sortDraw() {
  const r = sortRun;
  while (r.i < r.ids.length && !newsItem(r.ids[r.i])) r.i++;
  if (r.i >= r.ids.length) return sortFinish();
  const it = newsItem(r.ids[r.i]);
  const by = [it.author, it.source].filter(Boolean)[0] || "";
  const key = it.message ? sentences(it.message)[0] || "" : it.so_what || "";
  $("#modal-title").textContent = r.i + 1 + " / " + r.ids.length;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか固定文字
  $("#modal-body").innerHTML =
    '<div class="st">' +
    '<h3 class="st-head">' + esc(it.headline || it.title || "") + "</h3>" +
    '<div class="np-by">' + esc(by) + "</div>" +
    (key ? '<p class="st-key">' + esc(key) + "</p>" : "") +
    '<div class="st-btns">' +
    '<button class="ghost" data-action="sort-pick" data-v="yes">興味あり</button>' +
    '<button class="ghost" data-action="sort-pick" data-v="later">後で</button>' +
    '<button class="ghost" data-action="sort-pick" data-v="no">興味なし</button>' +
    "</div>" +
    '<div class="st-chips">' +
    SORT_REASONS.map((x) => '<button class="ghost small" data-action="sort-pick" data-v="no" data-r="' + esc(x) + '">' + esc(x) + "</button>").join("") +
    "</div>" +
    (r.log.length > r.sent ? '<button class="text-btn" data-action="sort-undo">1つ前に戻る</button>' : "") +
    "</div>";
}

function sortPick(v, reason) {
  const r = sortRun;
  if (!r || r.i >= r.ids.length) return;
  const id = r.ids[r.i];
  newsSort[id] = { v, ...(reason ? { r: reason } : {}), d: (newsData && newsData.date) || today() };
  saveNewsSort();
  r.log.push({ id, v, reason: reason || null });
  r.i++;
  sortSendUpTo(r, r.log.length - 1);
  sortDraw();
}

function sortUndo() {
  const r = sortRun;
  if (!r || r.log.length <= r.sent) return;
  const last = r.log.pop();
  delete newsSort[last.id];
  saveNewsSort();
  r.i = r.ids.indexOf(last.id);
  sortDraw();
}

/** log の先頭から n 件目までの仕分けを、ニュースを作る側に送る (more か hide)。後では送らない */
function sortSendUpTo(r, n) {
  const jobs = r.log.slice(r.sent, n);
  r.sent = Math.max(r.sent, n);
  for (const x of jobs) {
    const it = newsItem(x.id);
    if (!it || x.v === "later") continue;
    sortSend = sortSend.then(() => newsFeedback(it, x.v === "yes" ? "more" : "hide", x.reason ? { reason: x.reason } : null)).catch(() => {});
  }
}

/** 仕分けを終える。残りを送り、仕分けた全件 (後で・理由も含む) を1つのファイルに残す。
 *  ニュースを作る側は feedback のファイルを処理したら消すので、理由はこちらにだけ残る */
function sortFlush() {
  const r = sortRun;
  sortRun = null;
  if (!r || !r.log.length) return;
  sortSendUpTo(r, r.log.length);
  const items = r.log.map((x) => {
    const it = newsItem(x.id) || {};
    return { item_id: x.id, headline: it.headline || it.title || "", theme: it.theme || null, source: it.source || null, choice: x.v, reason: x.reason };
  });
  const text = JSON.stringify({ news_date: (newsData && newsData.date) || null, sorted_at: new Date().toISOString(), items }, null, 1);
  sortSend = sortSend.then(() => queueOrRun({ kind: "putFile", path: P.intuSort + "/" + stamp() + ".json", text, message: "brain-intuition: sort " + items.length })).catch(() => {});
  if (view === "news") renderNews();
}

function sortFinish() {
  sortFlush();
  sortSummary();
}

/** 仕分けを終えたら、興味ありの記事を並べる。押すとすぐ感覚を言葉にする画面になる。無ければ閉じる */
function sortSummary() {
  let day = "";
  try { day = localStorage.getItem(INTU_DAY_KEY) || ""; } catch {}
  const list = day === today() ? [] : intuTargets();
  if (!list.length) {
    $("#modal").hidden = true;
    return;
  }
  $("#modal-title").textContent = "感覚を言葉にする記事を1本選ぶ";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
  $("#modal-body").innerHTML =
    '<div class="su">' +
    list.map((it) => '<button class="su-head" data-action="intu-start" data-id="' + esc(it.id) + '">' + esc(it.headline || it.title || "") + "</button>").join("") +
    "</div>";
  $("#modal").hidden = false;
}

// 仕分けの途中で閉じたときも、そこまでの仕分けを送る
new MutationObserver(() => {
  if ($("#modal").hidden && sortRun) sortFlush();
}).observe(document.getElementById("modal"), { attributes: true, attributeFilter: ["hidden"] });

function intuStart(id) {
  if (!newsItem(id)) return;
  if (!intu || intu.id !== id) intu = { id, start: Date.now(), first: "", conf: "", locked: false, firstSec: 0, notes: "" };
  intuDraw();
  $("#modal").hidden = false;
  clearInterval(intuTimer);
  intuTimer = setInterval(intuTick, 1000);
  intuTick();
}

function intuDraw() {
  const it = newsItem(intu.id) || {};
  const key = it.message ? sentences(it.message)[0] || "" : it.so_what || "";
  $("#modal-title").textContent = "感覚を言葉にする";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか固定文字
  $("#modal-body").innerHTML =
    '<div class="iu">' +
    '<div class="iu-timer" id="iu-timer"></div>' +
    '<h3 class="st-head">' + esc(it.headline || it.title || "") + "</h3>" +
    (key ? '<p class="st-key">' + esc(key) + "</p>" : "") +
    '<p class="iu-q">' + INTU_Q + "</p>" +
    '<input id="iu-first" maxlength="120" autocomplete="off" placeholder="調べずに、最初の感覚を1行で" value="' + esc(intu.first) + '"' + (intu.locked ? " readonly" : "") + ">" +
    '<div class="seg small iu-conf">' +
    INTU_CONF.map(([k, label]) =>
      '<button class="' + (intu.conf === k ? "active" : "") + '" data-action="intu-conf" data-c="' + k + '"' + (intu.locked ? " disabled" : "") + ">" + label + "</button>"
    ).join("") +
    "</div>" +
    (intu.locked
      ? '<div class="st-chips">' + INTU_HINTS.map((h) => '<button class="ghost small" data-action="intu-hint" data-h="' + h + '">' + h + "</button>").join("") + "</div>" +
        '<textarea id="iu-notes" rows="8" placeholder="思いつくまま書き足す">' + esc(intu.notes) + "</textarea>" +
        '<div class="btn-row"><button class="primary" data-action="intu-save">記録する</button></div>'
      : "") +
    "</div>";
}

function intuTick() {
  const el = $("#iu-timer");
  if (!el || !intu) return clearInterval(intuTimer);
  const left = INTU_SEC - Math.floor((Date.now() - intu.start) / 1000);
  el.classList.toggle("over", left <= 0);
  el.textContent = left > 0 ? "残り " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "5分たちました。ここで書き終えます。";
}

/** 自信を選ぶと、最初の1行が決まる (あとから書き直せない) */
function intuLock(conf) {
  if (!intu) return;
  intu.first = ($("#iu-first").value || "").trim();
  if (!intu.first) return toast("最初の感覚を1行で書いてください。", 2500);
  intu.conf = conf;
  intu.locked = true;
  intu.firstSec = Math.round((Date.now() - intu.start) / 1000);
  intuDraw();
  intuTick();
  $("#iu-notes").focus();
}

function intuHint(h) {
  const ta = $("#iu-notes");
  if (!ta) return;
  ta.value = (ta.value.trim() ? ta.value.replace(/\s+$/, "") + "\n" : "") + h + ": ";
  intu.notes = ta.value;
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

async function intuSave() {
  if (!intu || !intu.locked) return;
  intu.notes = $("#iu-notes").value || "";
  const it = newsItem(intu.id) || {};
  const rec = {
    item_id: intu.id,
    headline: it.headline || it.title || "",
    source: it.source || null,
    url: it.primary_url || it.url || null,
    news_date: (newsData && newsData.date) || null,
    question: INTU_Q,
    first_line: intu.first,
    confidence: intu.conf,
    first_sec: intu.firstSec,
    notes: intu.notes.trim(),
    total_sec: Math.round((Date.now() - intu.start) / 1000),
    created: new Date().toISOString(),
  };
  const name = stamp() + "_" + String(intu.id).replace(/[^\w-]/g, "").slice(0, 40) + ".json";
  clearInterval(intuTimer);
  intuDone.add(intu.id);
  try {
    localStorage.setItem(INTU_DONE_KEY, JSON.stringify([...intuDone].slice(-NEWS_READ_MAX)));
    localStorage.setItem(INTU_DAY_KEY, today());
  } catch {}
  intu = null;
  $("#modal").hidden = true;
  if (view === "news") renderNews();
  const ok = await queueOrRun({ kind: "putFile", path: P.intuNotes + "/" + name, text: JSON.stringify(rec, null, 1), message: "brain-intuition: note" });
  if (ok) toast("記録しました。", 2000);
}

document.addEventListener("input", (e) => {
  if (!intu) return;
  if (e.target.id === "iu-first") intu.first = e.target.value;
  else if (e.target.id === "iu-notes") intu.notes = e.target.value;
});

async function newsOlder() {
  if (!newsDays) {
    try {
      const files = await GH.listDir(P.newsDir);
      newsDays = files
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f.name))
        .map((f) => f.name.slice(0, 10))
        .sort()
        .reverse();
    } catch {
      newsDays = [];
    }
  }
  if (!newsDays.length) return toast("過去のニュースはありません。");
  const cur = newsDay || (newsData && newsData.date);
  const i = newsDays.indexOf(cur);
  const next = i < 0 ? newsDays[0] : newsDays[i + 1];
  if (!next) return toast("これより前のニュースはありません。");
  newsDay = next;
  newsData = null;
  renderNews();
}


// ---------------------------------------------------------------- 知るの面 (ニュース/本/特異点)
// タブを増やさず、知るの上の切り替えで移る。どれも「外から理解の材料を入れる」もの
let knowSub = localStorage.getItem("brain.know.sub") || "news";
if (!["news", "books", "signals"].includes(knowSub)) knowSub = "news";

function setKnowSub(sub) {
  if (sub !== knowSub) recShowing = "";
  knowSub = sub;
  try { localStorage.setItem("brain.know.sub", sub); } catch {}
  $$("#know-seg button").forEach((b) => b.classList.toggle("active", b.dataset.know === sub));
  for (const k of ["news", "books", "signals"]) $("#know-" + k).hidden = k !== sub;
}

async function renderKnow() {
  setKnowSub(knowSub);
  if (knowSub === "books") await renderBooks();
  else if (knowSub === "signals") await renderSignals();
  else await renderNews();
}

/** http(s) 以外のリンクは出さない */
function safeUrl(u) {
  return /^https?:\/\//i.test(String(u || "")) ? String(u) : "";
}
/** vault 相対パス (30_競争戦略/xxx.md)→ リポジトリのパス */
function vaultPath(f) {
  const s = String(f || "").replace(/^\/+/, "");
  return s.startsWith("vault/") ? s : P.vault + "/" + s;
}
/** つながるフレーム (vault のノート)を、開けるボタンの列にする */
function framesHtml(frames) {
  const list = (Array.isArray(frames) ? frames : []).filter(Boolean);
  if (!list.length) return "";
  return (
    '<div class="kn-frames"><b>関係するフレーム</b>' +
    list
      .map((f) => `<button class="kn-frame" data-action="open-note" data-path="${esc(vaultPath(f))}">${phrase(String(f).split("/").pop().replace(/\.md$/, "").replace(/^[A-Z] /, ""))}</button>`)
      .join("") +
    "</div>"
  );
}
/** 根拠の並び (誰が・何を・どこで) */
function evidenceHtml(list, title) {
  const ev = (Array.isArray(list) ? list : []).filter(Boolean);
  if (!ev.length) return "";
  return (
    `<div class="kn-block"><b>${esc(title)}</b>` +
    ev
      .map((e) => {
        const u = safeUrl(e.url);
        const head = [e.who || e.person, e.date].filter(Boolean).map(esc).join(" · ");
        const body = esc(e.what || e.note || e.claim || "");
        return `<div class="kn-ev">${head ? `<span class="kn-ev-who">${head}</span>` : ""}${body}${
          u ? ` <a href="${esc(u)}" target="_blank" rel="noopener noreferrer">出典</a>` : ""
        }</div>`;
      })
      .join("") +
    "</div>"
  );
}
/** 依頼の一覧から、ある種類の依頼を読む (新しい順。n件まで) */
async function readTasks(dir, type, n) {
  const files = (await GH.listDir(dir)).filter((f) => f.name.endsWith("_" + type + ".json"));
  files.sort((a, b) => (a.name < b.name ? 1 : -1));
  return Promise.all(
    files.slice(0, n).map(async (f) => {
      try { return { f, d: (await GH.getJSON(f.path, null)).data }; } catch { return { f, d: null }; }
    })
  );
}
function knLoading(el) {
  el.innerHTML = '<div class="kn-empty"><span class="spinner"></span>読み込み中…</div>';
}
const KN_EMPTY = (title, body) => `<div class="kn-empty"><b>${esc(title)}</b>${esc(body)}</div>`;

// ---- 本棚
const BOOK_COLORS = {
  strategy: "#b5523b", cognition: "#3f8f8a", problem: "#c8892f", org: "#6f8f3e", leadership: "#7a5c9e", comm: "#3d6fa3",
  economy: "#8a6a2f", biology: "#4f7f52", math_physics: "#5a6aa0", history: "#8c4f3f", philosophy: "#6b5b7b", golf: "#2f7d5b", novel: "#9a4f6a",
  marketing: "#b0663a", finance: "#4a7a8c", landscape: "#5f8a3a", career: "#7a7f8a", other: "#8a8170",
};
const BOOK_STATUS = { want: "読みたい", reading: "読んでいる", read: "読んだ" };
const BOOK_KIND = { original: "原典", expert_pick: "専門家が推薦" };
let bookshelf = null;     // bookshelf.json
let bookStatus = null;    // status.json(端末で変えた分も反映済み)
let bookOwned = null;     // owned.json の books(手元にある本。写真と Amazon の購入履歴から)
let bookCats = null;      // owned.json の categories(読んだ本を分ける箱。[{id, label}])
let ownedFilter = "";
const bookAt = { domain: null };
let bookRec = null;       // { pending: bool, last: 依頼JSON|null }
// おすすめの結果は、届いてから最初に本の画面を開いたときだけ出す。見た結果は端末に覚え、次に開いたときは出さない
let recSeen = (() => { try { return localStorage.getItem("brain.bookRec.seen") || ""; } catch { return ""; } })();
let recShowing = "";

async function loadBooks() {
  if (!bookshelf) bookshelf = await DB.get("bookshelf");
  if (!bookStatus) bookStatus = (await DB.get("bookStatus")) || {};
  if (!bookOwned) bookOwned = (await DB.get("bookOwned")) || null;
  if (!bookCats) bookCats = (await DB.get("bookCats")) || null;
  const [shelf, st, own] = await Promise.all([GH.getJSON(P.bookshelf, null), GH.getJSON(P.bookStatus, {}), GH.getJSON(P.bookOwned, null)]);
  bookOwned = own.data && Array.isArray(own.data.books) ? own.data.books : [];
  await DB.set("bookOwned", bookOwned);
  bookCats = own.data && Array.isArray(own.data.categories) ? own.data.categories : [];
  await DB.set("bookCats", bookCats);
  bookshelf = shelf.data && typeof shelf.data === "object" ? shelf.data : { domains: [], books: [] };
  // まだ送れていない変更 (端末の送信待ち)は、その値を上に重ねる
  const remote = st.data && typeof st.data === "object" && !Array.isArray(st.data) ? st.data : {};
  for (const j of (await DB.qAll()) || []) {
    if (j.kind !== "bookStatus") continue;
    if (j.status) remote[j.id] = { status: j.status, updated: j.date };
    else delete remote[j.id];
  }
  bookStatus = remote;
  await DB.set("bookshelf", bookshelf);
  await DB.set("bookStatus", bookStatus);
}

async function loadBookRec() {
  const [pend, done] = await Promise.all([readTasks(P.pending, "books", 5), readTasks(P.done, "books", 4)]);
  const isRec = (d) => d && d.payload && d.payload.mode === "recommend";
  bookRec = {
    pending: pend.some(({ d }) => isRec(d)),
    last: (done.find(({ d }) => isRec(d)) || {}).d || null,
  };
}

const isRead = (b) => ((bookStatus || {})[b.id] || {}).status === "read";

/** 買う場所。ASIN は持たないので、書名と著者で Amazon を検索する */
const amazonUrl = (b) => "https://www.amazon.co.jp/s?i=stripbooks&k=" + encodeURIComponent([b.ja_title || b.title, (b.author || "").split(/[,、&]/)[0]].filter(Boolean).join(" "));

const bookById = (id) => ((bookshelf && bookshelf.books) || []).find((b) => b.id === id);

function bookCard(b) {
  const st = (bookStatus || {})[b.id];
  return `<button class="kn-book" data-action="book-detail" data-id="${esc(b.id)}" style="--c:${esc(BOOK_COLORS[b.domain] || "#8a6a2f")}">
    <span class="kn-book-title">${phrase(b.ja_title || b.title)}</span>
    <span class="kn-book-by">${esc([b.author, b.year].filter(Boolean).join(" · "))}</span>
    <span class="kn-tags">${b.kind ? `<i>${esc(BOOK_KIND[b.kind] || b.kind)}</i>` : ""}${b.level ? `<i>${esc(b.level)}</i>` : ""}${
      st && BOOK_STATUS[st.status] ? `<i class="kn-st ${esc(st.status)}">${esc(st.status === "read" ? "読了" : BOOK_STATUS[st.status])}</i>` : ""
    }</span></button>`;
}

function recHtml() {
  if (!bookRec) return "";
  if (bookRec.pending) return '<div class="kn-note"><span class="spinner"></span>AIが今の関心に合う本を選んでいます (目安は10分)。</div>';
  const r = bookRec.last && bookRec.last.result;
  if (!r) return "";
  const key = String(bookRec.last.created || "");
  if (key !== recShowing) {
    if (key === recSeen) return "";
    recSeen = recShowing = key;
    try { localStorage.setItem("brain.bookRec.seen", key); } catch {}
  }
  const picks = (Array.isArray(r.picks) ? r.picks : []).map((p) => ({ p, b: bookById(p.book_id) })).filter((x) => x.b);
  return `<div class="kn-rec"><b>直近のおすすめ</b><span class="kn-rec-when">${esc(fmtTime(bookRec.last.created))}</span>
    ${r.summary_for_user ? `<p>${esc(r.summary_for_user)}</p>` : ""}
    ${picks.map(({ p, b }) => `${bookCard(b)}${p.reason ? `<p class="kn-reason">${esc(p.reason)}</p>` : ""}`).join("")}</div>`;
}

async function renderBooks(opts = {}) {
  const root = $("#know-books");
  if (!bookshelf) bookshelf = await DB.get("bookshelf");
  if (!bookOwned) bookOwned = await DB.get("bookOwned");
  if (!bookCats) bookCats = await DB.get("bookCats");
  if (!bookshelf) knLoading(root);
  else drawBooks();
  if (opts.noFetch) return;
  try {
    await Promise.all([loadBooks(), loadBookRec().catch(() => {})]);
  } catch (e) {
    if (!bookshelf) {
      // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
      root.innerHTML = KN_EMPTY("本棚のデータを読み込めませんでした", e.message);
      return;
    }
  }
  if (view === "news" && knowSub === "books") drawBooks();
}

function drawBooks() {
  const root = $("#know-books");
  const domains = (bookshelf && Array.isArray(bookshelf.domains) ? bookshelf.domains : []);
  const books = (bookshelf && Array.isArray(bookshelf.books) ? bookshelf.books : []);
  const D = bookAt.domain ? domains.find((d) => d.id === bookAt.domain) : null;
  let html;
  if (String(bookAt.domain || "").startsWith("_read:")) {
    // 読んだ本の箱の中身: 本棚で「読んだ」にした本と、手元にある本のうち、その分類のもの
    const id = bookAt.domain.slice(6);
    const c = readCats().find((x) => x.id === id) || { id, label: "その他" };
    const list = books.filter((b) => isRead(b) && readCatOf(b.domain) === id);
    const own = ownedOnly().filter((o) => readCatOf(o.cat) === id);
    html = `<button class="kn-back" data-action="book-domain" data-id="_read">← 読んだ本に戻る</button>
      <h2 class="kn-hero" style="--c:${esc(BOOK_COLORS[id] || "#8a6a2f")}">${phrase(c.label)}<span class="kn-date">読んだ本 ${list.length + own.length}冊</span></h2>
      ${list.length ? `<div class="kn-books">${list.map(bookCard).join("")}</div>` : ""}
      ${own.length ? `<div class="kn-owned">${ownedListHtml(own, true)}</div>` : ""}
      ${!list.length && !own.length ? KN_EMPTY("この分類の読んだ本はありません", "") : ""}`;
  } else if (bookAt.domain === "_read") {
    html = `<button class="kn-back" data-action="book-go">← 本棚に戻る</button>
      ${readBoxesHtml(books)}`;
  } else if (D) {
    // 棚には読んだ本も残し、「読了」の印を付けて後ろに並べる
    const list = books.filter((b) => b.domain === D.id);
    list.sort((a, b) => isRead(a) - isRead(b));
    html = `<button class="kn-back" data-action="book-go">← 本棚に戻る</button>
      <h2 class="kn-hero" style="--c:${esc(BOOK_COLORS[D.id] || "#8a6a2f")}">${phrase(D.label)}</h2>
      <div class="btn-row"><button class="ghost" data-action="book-rec" data-domain="${esc(D.id)}">この棚から本を薦めてもらう</button></div>
      ${recHtml()}
      <div class="kn-books">${list.map(bookCard).join("") || KN_EMPTY("この棚にはまだ本がありません", "毎月1日にAIが本棚を見直し、原典を追加します。")}</div>`;
  } else {
    const read = (id) => books.filter((b) => b.domain === id && isRead(b)).length;
    html = `<div class="kn-hero-row"><h2 class="kn-hero">本棚</h2><button class="kn-rec" data-action="book-rec">本を薦めてもらう</button></div>
      ${recHtml()}
      ${
        books.length
          ? `<div class="kn-shelves">${domains
              .map((d) => {
                const n = books.filter((b) => b.domain === d.id).length;
                return `<button class="kn-shelf" data-action="book-domain" data-id="${esc(d.id)}" style="--c:${esc(BOOK_COLORS[d.id] || "#8a6a2f")}">
                  <span class="kn-shelf-name">${phrase(d.label)}</span>
                  <span class="kn-shelf-n">${n}冊${read(d.id) ? ` ・ 読了${read(d.id)}冊` : ""}</span></button>`;
              })
              .join("")}<button class="kn-shelf" data-action="book-domain" data-id="_read"><span class="kn-shelf-name">読んだ本</span><span class="kn-shelf-n">${books.filter(isRead).length + ownedOnly().length}冊</span></button></div>`
          : KN_EMPTY("本棚にはまだ本がありません", "毎月1日にAIが本棚を見直し、最初の本を追加します。")
      }`;
  }
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・数値・固定文字
  root.innerHTML = html;
}

/** 書名の比べ方: 記号・空白・全角半角の違いを無視する */
const bookKey = (t) => String(t || "").normalize("NFKC").toLowerCase().replace(/[\s\-‐―ー・:：、。!！?？「」『』()（）[\]〔〕]/g, "");
/** 読んだ本を分ける箱の一覧。owned.json の categories が無ければ、本棚の分類に「その他」を足す */
function readCats() {
  if (Array.isArray(bookCats) && bookCats.length) return bookCats;
  return [...((bookshelf && bookshelf.domains) || []), { id: "other", label: "その他" }];
}
/** 分類の id を箱の id にそろえる。箱に無い分類は「その他」に入れる */
function readCatOf(id) {
  return readCats().some((c) => c.id === id) ? id : "other";
}
/** 本棚の「読んだ本」を開いたときの、分類の箱。本棚で読んだ本と手元にある本を、分類ごとに数える。
 *  絞り込みの欄に文字があれば、箱の代わりに当たった本を並べる */
function readBoxesHtml(books) {
  const shelfRead = books.filter(isRead);
  const own = ownedOnly();
  const total = shelfRead.length + own.length;
  if (!total) return `<h2 class="kn-hero">読んだ本</h2>${KN_EMPTY("まだ読んだ本はありません", "本の詳細画面で「読んだ」を押すと、ここに入ります。")}`;
  return `<h2 class="kn-hero">読んだ本<span class="kn-date">${total}冊</span></h2>
    <input id="owned-q" class="kn-owned-q" placeholder="書名・著者で探す" value="${esc(ownedFilter)}">
    <div id="owned-list">${readResultsHtml(books)}</div>`;
}
function readResultsHtml(books) {
  const shelfRead = books.filter(isRead);
  const own = ownedOnly();
  const q = bookKey(ownedFilter);
  if (q) {
    const hit = shelfRead.filter((b) => bookKey((b.ja_title || "") + b.title + (b.author || "")).includes(q));
    return `${hit.length ? `<div class="kn-books">${hit.map(bookCard).join("")}</div>` : ""}<div class="kn-owned">${ownedListHtml(own)}</div>`;
  }
  const count = (id) => shelfRead.filter((b) => readCatOf(b.domain) === id).length + own.filter((o) => readCatOf(o.cat) === id).length;
  return `<div class="kn-shelves">${readCats()
    .map((c) => ({ c, n: count(c.id) }))
    .filter((x) => x.n)
    .map(({ c, n }) => `<button class="kn-shelf" data-action="book-domain" data-id="_read:${esc(c.id)}" style="--c:${esc(BOOK_COLORS[c.id] || "#8a6a2f")}">
      <span class="kn-shelf-name">${phrase(c.label)}</span><span class="kn-shelf-n">${n}冊</span></button>`)
    .join("")}</div>`;
}
/** 手元の本のうち、本棚の「読んだ」と重ならないもの。新しく買った順 */
function ownedOnly() {
  const shelfRead = ((bookshelf && bookshelf.books) || []).filter(isRead).map((b) => bookKey(String(b.ja_title || b.title).split(/[:：]/)[0]));
  return (bookOwned || [])
    .filter((o) => { const k = bookKey(o.title); return !shelfRead.some((r) => r.length >= 4 && k.includes(r)); })
    .sort((a, b) => String(b.bought || "9999").localeCompare(String(a.bought || "9999")));
}
function ownedListHtml(own, all) {
  const q = all ? "" : bookKey(ownedFilter);
  const hits = q ? own.filter((o) => bookKey(o.title + (o.author || "")).includes(q)) : own;
  return hits
    .map((o) => `<button class="kn-owned-row" data-action="owned-detail" data-id="${esc(o.title)}"><span class="kn-owned-t">${esc(o.title)}</span><span class="kn-owned-m">${esc(
      [o.author, o.format === "kindle" ? "Kindle" : o.source === "amazon" ? "紙の本" : "本棚の写真", o.bought].filter(Boolean).join(" · ")
    )}</span></button>`)
    .join("") || '<div class="kn-owned-row"><span class="kn-owned-m">該当する本はありません</span></div>';
}
/** 手元にある本 o に当たる、Vault の本のノート (70_事例/書籍/ の下) のパスを返す。見つからなければ null。
 *  ノートの名前は「書名-著者」か「『書名』…」。書名が同じか、片方がもう片方を含めば同じ本とみなす。
 *  書名で見つからず、著者の本が手元にもノートにも1冊ずつしか無いときは、著者で当てる (原題と邦題が違う本のため) */
function matchBookNote(o, paths, owned) {
  const tk = bookKey(o.title), ak = bookKey(o.author);
  const notes = paths.map((p) => {
    const n = p.split("/").pop().replace(/\.md$/, "");
    const m = n.match(/^『(.+?)』(.*)$/);
    const i = n.lastIndexOf("-");
    const [t, a] = m ? [m[1], m[2]] : i > 0 ? [n.slice(0, i), n.slice(i + 1)] : [n, ""];
    return { p, t: bookKey(t), a: bookKey(a) };
  });
  const same = notes.find((x) => x.t === tk);
  if (same) return same.p;
  const near = (x) => Math.min(x.t.length, tk.length) >= 4 && (x.t.includes(tk) || tk.includes(x.t));
  const hit = notes.find(near);
  if (hit) return hit.p;
  const byA = ak ? notes.filter((x) => x.a && ak.includes(x.a)) : [];
  const mine = ak ? owned.filter((b) => bookKey(b.author) === ak) : [];
  if (byA.length === 1 && mine.length === 1) return byA[0].p;
  // 本棚の本は、書名に副題が付き、著者が英語のことがある (例: HIGH OUTPUT MANAGEMENT 人を育て…、Andrew S. Grove)。
  // そのときは、書名の重なる手元にある本を探し、その本の書名と著者で探し直す
  if (owned.includes(o)) return null;
  const twin = owned.find((b) => { const k = bookKey(b.title); return Math.min(k.length, tk.length) >= 4 && (k.includes(tk) || tk.includes(k)); });
  return twin ? matchBookNote(twin, paths, owned) : null;
}
/** 要約とハイライトを書いた本のノートが Vault にあれば、ボタンの列 sel の先頭に「本のノートを読む」を足す。
 *  本棚の本と手元にある本の両方の画面で使う。ノートの一覧を読めなければ、そう知らせる */
async function addBookNoteButton(o, sel) {
  const idx = await loadNoteIndex();
  const row = $(sel);
  if (!row || $("#modal").hidden) return;
  if (!idx) return toast("本のノートの一覧を読めませんでした。電波のある所で開き直してください。");
  const paths = Object.values(idx).filter((x) => x.includes("/70_事例/書籍/") && !x.includes("/読書感想/") && !x.endsWith("/_INDEX.md"));
  const path = matchBookNote(o, paths, bookOwned || []);
  if (!path) return;
  row.querySelectorAll(".primary").forEach((x) => { x.className = "ghost"; });
  row.insertAdjacentHTML("afterbegin", `<button class="primary" data-action="open-note" data-path="${esc(path)}">本のノートを読む</button>`);
}
document.addEventListener("input", (e) => {
  if (e.target.id !== "owned-q") return;
  ownedFilter = e.target.value;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・数値
  $("#owned-list").innerHTML = readResultsHtml((bookshelf && bookshelf.books) || []);
});

function bookGo(domain) {
  bookAt.domain = domain;
  navPush();
  drawBooks();
  window.scrollTo(0, 0);
}

function bookDetail(id) {
  const b = bookById(id);
  if (!b) return;
  const st = ((bookStatus || {})[b.id] || {}).status || "";
  const sub = b.ja_title && b.title && b.ja_title !== b.title ? b.title : "";
  $("#modal-title").textContent = "本棚";
  // 読む順番: 書名 → 著者 → 読書の状況 → 選んだ理由 → 操作 → 根拠。書誌情報は畳む (デザインレビュー④)
  const biblio = [sub, [b.year, b.ja_note].filter(Boolean).join(" · ")].filter(Boolean);
  const tags = [b.kind && (BOOK_KIND[b.kind] || b.kind), b.level].filter(Boolean);
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase() (中で esc())・固定文字
  $("#modal-body").innerHTML = `<div class="kn-detail bd" style="--c:${esc(BOOK_COLORS[b.domain] || "#8a6a2f")}">
    <h3 class="kn-d-title bd-title">${phrase(b.ja_title || b.title)}</h3>
    ${b.author ? `<div class="bd-author">${esc(b.author)}</div>` : ""}
    <div class="bd-status" role="group" aria-label="読書の状況">${Object.entries(BOOK_STATUS)
      .map(([k, v]) => `<button class="${st === k ? "active" : ""}" data-action="book-status" data-id="${esc(b.id)}" data-s="${k}">${v}</button>`)
      .join("")}</div>
    ${b.why ? `<section class="bd-why"><h4>この本を選んだ理由</h4><p>${esc(b.why)}</p></section>` : ""}
    <div class="nd-actions" id="book-btns"><button class="ghost" data-action="book-deep" data-id="${esc(b.id)}">リサーチする</button>
      <button class="primary" data-action="ex-start" data-k="book" data-id="${esc(b.id)}">説明の練習</button></div>
    <div class="nd-links"><a href="${esc(amazonUrl(b))}" target="_blank" rel="noopener noreferrer">Amazonで探す</a></div>
    ${evidenceHtml(b.evidence, "選んだ根拠")}
    ${framesHtml(b.frames)}
    ${biblio.length || tags.length ? `<details class="nd-more"><summary>書誌情報</summary>${biblio.map((x) => `<p>${esc(x)}</p>`).join("")}${tags.length ? `<p>${esc(tags.join("・"))}</p>` : ""}</details>` : ""}
  </div>`;
  $("#modal").hidden = false;
  addBookNoteButton({ title: b.ja_title || b.title, author: b.author }, "#book-btns");
}

async function setBookStatus(id, status) {
  const cur = ((bookStatus || {})[id] || {}).status;
  const next = cur === status ? "" : status; // 同じものをもう一度押すと外す
  bookStatus = bookStatus || {};
  if (next) bookStatus[id] = { status: next, updated: today() };
  else delete bookStatus[id];
  await DB.set("bookStatus", bookStatus);
  bookDetail(id);
  drawBooks();
  await queueOrRun({ kind: "bookStatus", id, status: next, date: today() });
}

/** status.json は本ごとに書き足す (他の本の状態を消さない) */
async function pushBookStatus(job) {
  await GH.updateJSON(P.bookStatus, {}, (d) => {
    const data = d && typeof d === "object" && !Array.isArray(d) ? d : {};
    if (job.status) data[job.id] = { status: job.status, updated: job.date };
    else delete data[job.id];
    return data;
  }, `brain: 本の状態 ${job.id} ${job.status || "解除"}`);
}

// ---- 特異点
// 知るの3つ目の面の呼び名。ここだけ変えれば、タブ・見出し・依頼名がすべて変わる
const SIG_LABEL = "特異点";
$("#sig-tab").textContent = SIG_LABEL;
const SIG_ANOMALY = { overuse: "想定以上の頻度で使う", repurpose: "想定外の用途", self_mod: "利用者が改造", unexpected_buyer: "想定外の買い手", unexpected_time_place: "想定外の時間・場所" };
const SIG_CATEGORY = { entertainment: "エンタメ", goods: "日用品・グッズ" };
const SIG_STAGE = { seed: "事例がごく少数", early: "事例が増え始め", spreading: "広がり始め" };
let signalsData = null;
let signalsPending = false;
let signalsPast = []; // 過去の回 [{date, items}]。新しい回が先
// 特異点の評価。毎回の探索の前に AI が読み、好みのメモ (brain/signals/taste.md) を書き直す (signals_scan.md の §0)
let sigFeedback = null; // { <id>: { rating, reasons, title, category, anomaly, stage, rated } }
const SIG_RATING = { good: "面白い", ok: "ふつう", bad: "つまらない" };
const SIG_REASON = { surprise: "意外だった", business: "事業につながりそう", known: "もう知っていた", mundane: "身近すぎる", weak: "根拠が弱い" };

async function renderSignals() {
  const root = $("#know-signals");
  if (!sigFeedback) sigFeedback = (await DB.get("sigFeedback")) || {};
  GH.getJSON(P.sigFeedback, null).then(async ({ data }) => {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    sigFeedback = data;
    await DB.set("sigFeedback", sigFeedback);
    if (view === "news" && knowSub === "signals") drawSignals();
  }).catch(() => {});
  if (!signalsData) knLoading(root);
  else drawSignals();
  try {
    const [{ data }, pend] = await Promise.all([GH.getJSON(P.signalsLatest, null), readTasks(P.pending, "signals", 3).catch(() => [])]);
    signalsData = data && typeof data === "object" ? data : { items: [] };
    signalsPending = pend.length > 0;
    loadSignalsPast(); // 待たない。読めたら描き直す
  } catch (e) {
    if (!signalsData) {
      // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
      root.innerHTML = KN_EMPTY(SIG_LABEL + "のデータを読み込めませんでした", e.message);
      return;
    }
  }
  if (view === "news" && knowSub === "signals") drawSignals();
}

// 過去の回は brain/signals/YYYY-MM-DD.json に残っている。最新の回を除いて新しい順に読む
async function loadSignalsPast() {
  try {
    const files = (await GH.listDir("brain/signals"))
      .map((f) => f.name)
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n) && n !== ((signalsData && signalsData.date) || "") + ".json")
      .sort()
      .reverse();
    const got = await Promise.all(files.map((n) => GH.getJSON("brain/signals/" + n, null).then(({ data }) => data).catch(() => null)));
    signalsPast = got.filter((d) => d && Array.isArray(d.items) && d.items.length);
    if (view === "news" && knowSub === "signals") drawSignals();
  } catch {}
}

const sigRow = (it) => `<button class="kn-sig" data-action="sig-detail" data-id="${esc(it.id)}">
          <span class="kn-tags">${it.category ? `<i>${esc(SIG_CATEGORY[it.category] || it.category)}</i>` : ""}${it.stage ? `<i class="kn-st">${esc(SIG_STAGE[it.stage] || it.stage)}</i>` : ""}${
            sigRated(it.id) ? `<i class="sig-rated">${esc(SIG_RATING[sigRated(it.id)] || "")}</i>` : ""}</span>
          <span class="kn-book-title sig-title">${phrase(it.title)}</span>
          ${it.observed_use ? `<span class="kn-book-by">${esc(it.observed_use)}</span>` : ""}</button>`;

function drawSignals() {
  const d = signalsData || { items: [] };
  const items = Array.isArray(d.items) ? d.items : [];
  const html = `<h2 class="kn-hero">${esc(SIG_LABEL)}<span class="kn-date">${esc(d.date || "")}</span></h2>
    ${signalsPending ? '<div class="kn-note"><span class="spinner"></span>AIが探しています (目安は20分)。</div>' : ""}
    <div class="kn-books">${
      items.map(sigRow).join("") || KN_EMPTY("まだ" + SIG_LABEL + "はありません", "毎週月曜の朝に届きます。")
    }</div>
    ${d.report && items.length ? `<details class="nd-more"><summary>調査について</summary><p>${esc(d.report)}</p></details>` : ""}
    <div class="btn-row"><button class="ghost" data-action="sig-scan" ${signalsPending ? "disabled" : ""}>今すぐ探す</button></div>
    ${signalsPast.length ? `<details class="nd-more sig-past"${sigPastOpen ? " open" : ""}><summary>過去の${esc(SIG_LABEL)} (${signalsPast.length}回分・${signalsPast.reduce((n, p) => n + p.items.length, 0)}件)</summary>${
      signalsPast.map((p) => `<h3 class="sig-past-date">${esc(p.date || "")}</h3><div class="kn-books">${p.items.map(sigRow).join("")}</div>`).join("")
    }</details>` : ""}`;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・数値・固定文字
  $("#know-signals").innerHTML = html;
  const past = $("#know-signals .sig-past");
  if (past) past.addEventListener("toggle", () => { sigPastOpen = past.open; });
}

const sigRated = (id) => ((sigFeedback || {})[id] || {}).rating || "";
let sigPastOpen = false; // 過去の回を開いたままにする (描き直しで閉じないように)
const sigById = (id) => [((signalsData && signalsData.items) || []), ...signalsPast.map((p) => p.items)].flat().find((x) => x.id === id);

/** 評価のボタン。評価したら理由を選べる (任意・複数) */
function sigRateHtml(id) {
  const f = (sigFeedback || {})[id] || {};
  const reasons = f.reasons || [];
  return `<div class="bd-status sig-rate" role="group" aria-label="この事例の評価">${Object.entries(SIG_RATING)
    .map(([k, v]) => `<button class="${f.rating === k ? "active" : ""}" data-action="sig-rate" data-id="${esc(id)}" data-r="${k}">${v}</button>`)
    .join("")}</div>${
    f.rating
      ? `<div class="sig-reasons" role="group" aria-label="理由 (任意)">${Object.entries(SIG_REASON)
          .map(([k, v]) => `<button class="${reasons.includes(k) ? "active" : ""}" data-action="sig-reason" data-id="${esc(id)}" data-r="${k}">${v}</button>`)
          .join("")}</div>`
      : ""
  }`;
}

/** 評価を変える。同じ評価をもう一度押すと外す */
async function setSigFeedback(id, change) {
  const it = sigById(id);
  if (!it) return;
  sigFeedback = sigFeedback || {};
  const cur = sigFeedback[id] || { rating: "", reasons: [] };
  const next = change(structuredClone(cur));
  const entry = next.rating
    ? { rating: next.rating, reasons: next.rating === cur.rating ? next.reasons : [], title: it.title || "", category: it.category || "", anomaly: it.anomaly || "", stage: it.stage || "", rated: today() }
    : null;
  if (entry) sigFeedback[id] = entry;
  else delete sigFeedback[id];
  await DB.set("sigFeedback", sigFeedback);
  const top = $("#modal-body").scrollTop;
  sigDetail(id);
  $("#modal-body").scrollTop = top;
  drawSignals();
  await queueOrRun({ kind: "sigFeedback", id, entry });
}

/** feedback.json は事例ごとに書き足す (他の評価を消さない) */
async function pushSigFeedback(job) {
  await GH.updateJSON(P.sigFeedback, {}, (d) => {
    const data = d && typeof d === "object" && !Array.isArray(d) ? d : {};
    if (job.entry) data[job.id] = job.entry;
    else delete data[job.id];
    return data;
  }, `brain: 特異点の評価 ${job.id} ${job.entry ? job.entry.rating : "解除"}`);
}

function sigDetail(id) {
  const it = sigById(id);
  if (!it) return;
  const c = it.connects || {};
  $("#modal-title").textContent = SIG_LABEL;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・固定文字
  $("#modal-body").innerHTML = `<div class="kn-detail" style="--c:var(--amber)">
    <span class="kn-tags">${it.category ? `<i>${esc(SIG_CATEGORY[it.category] || it.category)}</i>` : ""}${
      it.anomaly ? `<i>${esc(SIG_ANOMALY[it.anomaly] || it.anomaly)}</i>` : ""}${it.stage ? `<i class="kn-st">${esc(SIG_STAGE[it.stage] || it.stage)}</i>` : ""}</span>
    <h3 class="kn-d-title">${phrase(it.title)}</h3>
    ${sigRateHtml(it.id)}
    <section class="bd-why"><h4>実際の使われ方</h4><p>${esc(it.observed_use || "")}</p></section>
    ${it.intended_use ? `<section class="bd-why"><h4>本来の使い方</h4><p>${esc(it.intended_use)}</p></section>` : ""}
    ${it.why ? `<section class="bd-why"><h4>そう使う理由 (仮説)</h4><p>${esc(it.why)}</p></section>` : ""}
    <section class="bd-why"><h4>どこまで確かめられているか</h4><p>${esc(
      [it.stage && SIG_STAGE[it.stage], (it.evidence || []).length ? `出典${it.evidence.length}件` : "", it.anomaly && SIG_ANOMALY[it.anomaly]].filter(Boolean).join("・") || "情報がありません"
    )}</p></section>
    <div class="nd-actions"><button class="ghost" data-action="sig-deep" data-id="${esc(it.id)}">リサーチする</button>
      <button class="primary" data-action="ex-start" data-k="signal" data-id="${esc(it.id)}">説明の練習</button></div>
    <div class="nd-links"><button class="text-btn" data-action="sig-panel" data-id="${esc(it.id)}">ペルソナ評価を依頼する</button></div>
    ${evidenceHtml(it.evidence, "見つけた出典")}
    ${evidenceHtml(c.foresight, "将来予測をする人の見解")}
    ${framesHtml(c.frames)}
  </div>`;
  $("#modal").hidden = false;
}

// ---- パネル
const PANEL_VERDICT = { edge_only: "尖り型だけが関心", crossing: "大衆型にも広がる見込み", mass: "大衆型も関心", none: "どちらも関心なし" };
const PANEL_AXES = [["stop", "目を留める"], ["understand", "理解できる"], ["want", "欲しくなる"], ["share", "人に勧める"], ["dislike", "嫌悪感"]];
let panelIndex = null;
let panelPending = [];

async function renderPanel() {
  const root = $("#panel-list");
  if (!panelIndex) knLoading(root);
  else drawPanel();
  try {
    const [{ data }, pend] = await Promise.all([GH.getJSON(P.panelIndex, []), readTasks(P.pending, "panel", 6).catch(() => [])]);
    panelIndex = Array.isArray(data) ? data : [];
    panelPending = pend.map(({ f, d }) => ({ f, title: (d && d.title) || f.name }));
  } catch (e) {
    if (!panelIndex) {
      // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
      root.innerHTML = KN_EMPTY("評価の結果を読み込めませんでした", e.message);
      return;
    }
  }
  if (view === "explore" && exploreSub === "panel") drawPanel();
}

function panelPath(p) {
  const s = String(p || "");
  return s.startsWith("brain/") ? s : P.panelDir + "/" + s.split("/").pop();
}

function drawPanel() {
  const pend = panelPending
    .map((x) => {
      const i = taskInfo(x.f.name);
      return `<div class="kn-note"><span class="spinner"></span>${esc(x.title)}<small>${i.mins != null ? `依頼から${i.mins}分経過 (目安は${i.eta}分)` : ""}</small></div>`;
    })
    .join("");
  const list = (panelIndex || [])
    .map((r) => `<button class="kn-sig" data-action="panel-open" data-path="${esc(panelPath(r.path))}">
      <span class="kn-tags">${r.verdict ? `<i class="kn-v ${esc(r.verdict)}">${esc(PANEL_VERDICT[r.verdict] || r.verdict)}</i>` : ""}<i>${esc(r.date || "")}</i></span>
      <span class="kn-book-title">${phrase(r.subject)}</span></button>`)
    .join("");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・数値・固定文字
  $("#panel-list").innerHTML = `<h3 class="kn-h">これまでのペルソナ評価</h3>${pend}<div class="kn-books">${
    list || (pend ? "" : KN_EMPTY("まだペルソナ評価はありません", ""))
  }</div>`;
}

const dots = (n) => {
  const v = Math.max(0, Math.min(3, Number(n) || 0));
  return `<span class="kn-dots" aria-label="${v}/3">${"●".repeat(v)}<span>${"●".repeat(3 - v)}</span></span>`;
};

async function panelOpen(path) {
  let r;
  try {
    toast("読み込み中…", 1200);
    r = (await GH.getJSON(path, null)).data;
  } catch (e) {
    return toast(e.message);
  }
  if (!r) return toast("評価の結果が見つかりません。");
  const s = r.summary || {};
  const ps = Array.isArray(r.personas) ? r.personas : [];
  $("#modal-title").textContent = "ペルソナ評価の結果";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか phrase()(中で esc())・数値・固定文字
  $("#modal-body").innerHTML = `<div class="kn-detail" style="--c:var(--accent)">
    <span class="kn-tags">${s.verdict ? `<i class="kn-v ${esc(s.verdict)}">${esc(PANEL_VERDICT[s.verdict] || s.verdict)}</i>` : ""}<i>${esc(r.date || "")}</i></span>
    <h3 class="kn-d-title">${phrase(r.subject)}</h3>
    ${r.description ? `<div class="kn-d-meta">${esc(r.description)}</div>` : ""}
    <div class="kn-avg"><div><small>大衆型の平均 (0〜3点)</small>${esc(s.mass_avg ?? "-")}</div><div><small>尖り型の平均 (0〜3点)</small>${esc(s.edge_avg ?? "-")}</div></div>
    ${s.reason ? `<div class="kn-block"><b>判定の理由</b>${esc(s.reason)}</div>` : ""}
    ${s.who_spreads ? `<div class="kn-block"><b>広める人</b>${esc(s.who_spreads)}</div>` : ""}
    ${s.what_blocks ? `<div class="kn-block"><b>広まりを妨げる要因</b>${esc(s.what_blocks)}</div>` : ""}
    ${s.translation ? `<div class="kn-block kn-tr"><b>大衆型に届けるための伝え方</b>${esc(s.translation)}</div>` : ""}
    ${Array.isArray(s.by_segment) && s.by_segment.length ? `<div class="kn-block"><b>層ごとの平均点 (0〜3点)</b>${s.by_segment
      .map((g) => `<div class="kn-seg"><span class="kn-seg-name">${esc(g.segment || "")}</span><span>大衆型 ${esc(g.mass ?? "-")}</span><span>尖り型 ${esc(g.edge ?? "-")}</span></div>`)
      .join("")}${Array.isArray(s.reach_segments) && s.reach_segments.length ? `<div class="kn-p-c">大衆型まで広がる層:${esc(s.reach_segments.join("、"))}</div>` : ""}</div>` : ""}
    <div class="kn-block"><b>ペルソナ${ps.length}人の回答</b>${ps
      .map((p) => `<div class="kn-persona">
        <div class="kn-p-head">${esc(p.label || p.id)}<i>${p.type === "edge" ? "尖り型" : "大衆型"}</i></div>
        <div class="kn-scores">${PANEL_AXES.map(([k, l]) => `<span>${l}${dots(p[k])}</span>`).join("")}</div>
        ${p.comment ? `<div class="kn-p-c">${esc(p.comment)}</div>` : ""}</div>`)
      .join("")}</div>
    ${r.caveats ? `<p class="hint">${esc(r.caveats)}</p>` : ""}
  </div>`;
  $("#modal").hidden = false;
}

async function requestPanel(subject, description, source) {
  if (!subject) return toast("評価する対象を入力してください。");
  const task = await createTask("panel", subject.slice(0, 50), { subject, description: description || "", source }, { stay: true });
  if (!task) return;
  toast("ペルソナ評価を依頼しました。結果は「調べる」の「ペルソナ評価」に約10分で出ます。", 5000);
  if (view === "explore" && exploreSub === "panel") renderPanel();
}

// ---------------------------------------------------------------- 記録
async function doCapture(withAI) {
  const text = $("#capture-text").value.trim();
  if (!text) return toast("記録する文章を入力してください。");
  if (captureKind === "kindle") {
    // ブラウザの Kindle ノートブック (read.amazon.co.jp/notebook)やアプリの共有文を貼り付けた場合。
    // 解析はワーカーに任せ、ここでは書名の確認だけ行う。
    showKindleConfirm({ format: "text", text, title: "", url: "", fileName: "", source: "paste" });
    return;
  }
  const name = `${stamp()}_${captureKind}.md`;
  const body =
    `---\ntype: inbox_raw\nkind: ${captureKind}\ncreated: ${new Date().toISOString()}\n` +
    `processed: false\nsource: mobile\n---\n\n${text}\n`;

  $("#capture-text").value = "";
  await queueOrRun({
    kind: "putFile",
    path: `${P.inbox}/${name}`,
    text: body,
    message: `brain: 記録 ${text.slice(0, 40)}`,
  });
  if (withAI) {
    await createTask("ingest", text.slice(0, 40), { raw_path: `${P.inbox}/${name}`, kind: captureKind, text });
  } else {
    toast("保存しました。");
  }
  refresh();
}

async function renderCapture() {
  let files = [];
  try {
    files = (await GH.listDir(P.inbox)).filter((f) => f.name.endsWith(".md"));
  } catch {}
  files.sort((a, b) => (a.name < b.name ? 1 : -1));
  const q = await DB.qAll();
  let html = q
    .filter((j) => j.path && j.path.startsWith(P.inbox))
    .map((j) => `<div class="card"><span class="badge running">未送信</span>${esc(j.path.split("/").pop())}</div>`)
    .join("");
  html += files
    .slice(0, 12)
    .map(
      (f) => `<div class="card">
        <div class="title clickable" data-action="open-note" data-path="${esc(f.path)}">${esc(f.name.replace(/\.md$/, ""))}</div>
        <div class="actions">
          <button data-action="open-note" data-path="${esc(f.path)}">読む</button>
          <button class="warn" data-action="delete-file" data-path="${esc(f.path)}" data-label="${esc(f.name)}">削除</button>
        </div></div>`
    )
    .join("");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#capture-list").innerHTML = html || EMPTY("まだ記録はありません。");
  renderBasket();
}

// 依頼ファイル名 (YYYY-MM-DD_HHMMSS_type.json)から経過分数と種類を取り出す
const TASK_LABEL = { ingest: "記録の整理", research: "リサーチ", connect: "ノート間の関係", lint: "ノートの点検", learn: "音声の作成", cards: "カードの作成", kindle: "ハイライトの取り込み", books: "本の推薦", signals: SIG_LABEL + "の探索", panel: "ペルソナ評価" };
// 実測ベースの目安 (分)。これを超えたら詰まっている可能性を伝える
const TASK_ETA = { ingest: 5, research: 15, connect: 10, lint: 8, learn: 12, cards: 8, kindle: 12, books: 10, signals: 20, panel: 10 };

function taskInfo(name) {
  const m = name.match(/^(\d{4})-?(\d{2})-?(\d{2})[_-](\d{2})(\d{2})(\d{2})[a-z]?_([a-z]+)(?:_\d+)?\.json$/);
  if (!m) return { kind: "", label: "", mins: null, eta: 12 };
  const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  const mins = Math.max(0, Math.floor((Date.now() - at) / 60000));
  const kind = m[7];
  return { kind, label: TASK_LABEL[kind] || kind, mins, eta: TASK_ETA[kind] || 12 };
}

// ---------------------------------------------------------------- 探る
// リサーチ依頼の状態 (PCのランナーとの取り決め)
//   簡易 (quick): pending → running → done
//   標準 (deep):  pending → awaiting_confirm(PCが問いを整える) → approved(アプリで確認) → 02:00 に running → done
const RS_STATUS = {
  pending: "受付済み",
  awaiting_confirm: "確認待ち",
  approved: "今夜実行予定",
  running: "実行中",
  done: "完了",
  error: "エラー",
};
const RS_MODE = { quick: "簡易版", deep: "標準版" };
const isResearchFile = (name) => /_research\.json$/.test(name);
const taskCache = {}; // sha → 依頼JSON。同じ中身は取り直さない
const rsByPath = {};  // 完了した依頼のパス → 依頼JSON(結果を開く時に使う)
/** ファイル名の日時を数字だけにする (2026-12-13_091351 と 20261213-091351 の両方の書き方を同じ順に並べる) */
const nameKey = (name) => String(name || "").replace(/\D/g, "").slice(0, 14);
const byNameDesc = (a, b) => (nameKey(a.name) < nameKey(b.name) ? 1 : nameKey(a.name) > nameKey(b.name) ? -1 : a.name < b.name ? 1 : -1);

async function readTask(f) {
  if (f.sha && taskCache[f.sha]) return taskCache[f.sha];
  let d = null;
  try { d = (await GH.getJSON(f.path, null)).data; } catch {}
  if (d && f.sha) taskCache[f.sha] = d;
  return d;
}

// 終わった依頼 (done)は中身が変わらないので、一覧に要る項目だけを端末 (IndexedDB)にも残し、ページ送りを軽くする
let doneCache = null; // パス → 依頼JSON(要る項目だけ)
let doneCacheTimer = null;
async function loadDoneCache() {
  if (!doneCache) doneCache = (await DB.get("doneTasks").catch(() => null)) || {};
  return doneCache;
}
function slimTask(d) {
  const r = d.result || {}, p = d.payload || {};
  return {
    type: d.type, title: d.title, status: d.status, error: d.error, created: d.created,
    completed_at: d.completed_at, finished_at: d.finished_at, done_at: d.done_at, updated_at: d.updated_at,
    payload: { mode: p.mode, question: p.question, sharpened_question: p.sharpened_question },
    result: { mode: r.mode, title: r.title, answer: r.answer, html_path: r.html_path, saved_path: r.saved_path },
  };
}
async function readDone(f) {
  const c = await loadDoneCache();
  if (c[f.path]) return c[f.path];
  let d = null;
  try { d = (await GH.getJSON(f.path, null)).data; } catch {}
  if (!d || typeof d !== "object") return null;
  c[f.path] = slimTask(d);
  clearTimeout(doneCacheTimer);
  doneCacheTimer = setTimeout(() => DB.set("doneTasks", doneCache).catch(() => {}), 400);
  return c[f.path];
}

/** 依頼の時刻 ("YYYY-MM-DD HH:MM")。終わった時刻があればそれ、なければ依頼した時刻 */
function taskWhen(d, name) {
  const iso = (d && (d.completed_at || d.finished_at || d.done_at || d.updated_at || d.created)) || "";
  const t = iso ? new Date(iso) : null;
  if (t && !isNaN(t)) {
    const p = (n) => String(n).padStart(2, "0");
    return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
  }
  const k = nameKey(name);
  return k.length >= 12 ? `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)} ${k.slice(8, 10)}:${k.slice(10, 12)}` : "";
}

function rsMode(d) {
  const m = (d && ((d.result && d.result.mode) || (d.payload && d.payload.mode))) || "";
  return m === "deep" || m === "quick" ? m : "";
}
const rsModeBadge = (mode) => (mode ? `<span class="badge rs-${mode}">${RS_MODE[mode]}</span>` : "");
const rsQuestion = (d) => (d && d.payload && (d.payload.question || d.payload.sharpened_question)) || "";

// ---- 依頼の状況 (ヘッダーの表示と、押すと開く一覧)
// 一覧に出すのは今動いている依頼だけ。終わった依頼は出さない。エラーは1回だけ出し、見たら消す
const ERR_SEEN_KEY = "brain.tasks.errSeen";
let taskState = { list: [], errs: [], queue: 0, paths: new Set() };
let doneFiles = [];      // brain/tasks/done の一覧 (新しい順)
let sheetErrs = null;    // 一覧を開いている間に出しているエラー
const errSeen = () => { try { return new Set(JSON.parse(localStorage.getItem(ERR_SEEN_KEY) || "[]")); } catch { return new Set(); } };
function markErrSeen(paths) {
  const s = errSeen();
  paths.forEach((p) => s.add(p));
  localStorage.setItem(ERR_SEEN_KEY, JSON.stringify([...s].slice(-200)));
}

/** 依頼の一覧を GitHub から読み直し、ヘッダーの表示を更新する */
async function loadTaskState() {
  let pend, done;
  try {
    [pend, done] = await Promise.all([GH.listDir(P.pending), GH.listDir(P.done)]);
  } catch {
    return taskState;
  }
  pend = pend.filter((f) => f.name.endsWith(".json"));
  doneFiles = done.filter((f) => f.name.endsWith(".json")).sort(byNameDesc);
  const list = await Promise.all(
    pend.map(async (f) => {
      const d = await readTask(f);
      return { f, d, st: (d && d.status) || "pending" };
    })
  );
  const seen = errSeen();
  const errs = list.filter((x) => x.st === "error" && !seen.has(x.f.path));
  // 直近3日に終わった依頼のうち、エラーで終わったもの
  const recent = doneFiles.filter((f) => { const m = taskInfo(f.name).mins; return m != null && m < 3 * 1440 && !seen.has(f.path); }).slice(0, 10);
  for (const f of recent) {
    const d = await readDone(f);
    if (d && d.status === "error") errs.push({ f, d, st: "error", done: true });
  }
  taskState = { list: list.filter((x) => x.st !== "error"), errs, queue: taskState.queue, paths: new Set(pend.map((f) => f.path)) };
  pendingTaskCount = taskState.list.filter((x) => x.st === "pending" || x.st === "running").length;
  await updatePendingBadge();
  if (isTaskSheetOpen()) renderTaskSheet();
  return taskState;
}

/** 依頼を変えた後: 今の画面を描き直す。調べる以外の画面では依頼の状況だけ読み直す */
function afterTaskChange() {
  refresh();
  if (view !== "explore") loadTaskState();
}

const isTaskSheetOpen = () => !$("#modal").hidden && !!$("#task-sheet");

function taskRow({ f, d, st, done }) {
  const i = taskInfo(f.name);
  const mode = d && d.type === "research" ? rsMode(d) : "";
  if (d && d.type === "research" && mode === "quick") i.eta = 10;
  const title = (d && d.title) || i.label || f.name.replace(/\.json$/, "");
  const kind = d && d.type !== "research" ? `<span class="badge rs-quick">${esc(TASK_LABEL[d.type] || i.label || "")}</span>` : "";
  const cancel = `<button class="warn" data-action="cancel-task" data-path="${esc(f.path)}" data-name="${esc(title)}">依頼を取り消す</button>`;
  const p = (d && d.payload) || {};
  if (st === "awaiting_confirm") {
    return `<div class="card rs-confirm">
      <div><span class="badge amber">${RS_STATUS.awaiting_confirm}</span>${rsModeBadge(mode)}</div>
      <div class="rs-label">元の問い</div>
      <div class="rs-orig">${esc(p.question || title)}</div>
      <div class="rs-label">PCが書き直した問い (編集できます)</div>
      <textarea class="rs-sq" rows="4">${esc(p.sharpened_question || p.question || "")}</textarea>
      <div class="actions">
        <button class="ok" data-action="rs-approve" data-path="${esc(f.path)}">この問いで今夜調べる</button>
        ${cancel}
      </div>
    </div>`;
  }
  if (st === "error") {
    return `<div class="card">
      <div><span class="badge error">エラー</span>${kind}${rsModeBadge(mode)}${esc(title)}</div>
      <div class="meta" style="color:var(--err)">${esc((d && d.error) || "原因は記録されていません。")}</div>
      ${done ? "" : `<div class="actions"><button data-action="delete-file" data-path="${esc(f.path)}" data-label="この依頼">依頼を消す</button></div>`}
    </div>`;
  }
  const over = (st === "pending" || st === "running") && i.mins != null && i.mins > i.eta;
  const cls = st === "approved" ? "" : over ? "amber" : "running";
  const spin = st === "running" || st === "pending" ? '<span class="spinner"></span>' : "";
  const note =
    st === "approved" ? "今夜2時から調べます。調べるのは1晩に1件です。"
    : st === "pending" && mode === "deep" ? "PCが問いを書き直しています。"
    : i.mins != null ? `依頼から${i.mins}分経過 (目安は${i.eta}分)` : "";
  const q = st === "approved" ? p.sharpened_question || p.question : p.question;
  return `<div class="card">
    <div><span class="badge ${cls}">${spin}${esc(RS_STATUS[st] || st)}</span>${kind}${rsModeBadge(mode)}${esc(title)}</div>
    ${q && q !== title ? `<div class="rs-orig">${esc(q)}</div>` : ""}
    ${note ? `<div class="meta">${esc(note)}</div>` : ""}
    ${st === "running" ? "" : `<div class="actions">${cancel}</div>`}
  </div>`;
}

function renderTaskSheet() {
  const order = { awaiting_confirm: 0, running: 1, pending: 2, approved: 3 };
  const list = taskState.list.slice().sort((a, b) => (order[a.st] ?? 9) - (order[b.st] ?? 9));
  const errs = (sheetErrs || []).filter((x) => x.done || taskState.paths.has(x.f.path));
  const active = list.some((x) => x.st === "pending" || x.st === "running");
  const html =
    (taskState.queue ? `<div class="card"><div><span class="badge running">未送信</span>${taskState.queue}件</div><div class="meta">電波が戻ったら自動で送ります。</div></div>` : "") +
    list.map(taskRow).join("") +
    errs.map(taskRow).join("") +
    (active ? `<div class="btn-row"><button class="ghost small" data-action="run-now">実行ログを見る</button></div>` : "");
  // 書き直し中の問いは、描き直しても消さない
  const typed = {};
  $$("#task-sheet .rs-confirm").forEach((c) => {
    const btn = c.querySelector("[data-action=rs-approve]");
    if (btn) typed[btn.dataset.path] = c.querySelector("textarea").value;
  });
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字
  $("#modal-body").innerHTML = `<div id="task-sheet" class="cards">${html || EMPTY("処理中の依頼はありません。")}</div>`;
  $$("#task-sheet .rs-confirm").forEach((c) => {
    const btn = c.querySelector("[data-action=rs-approve]");
    if (btn && typed[btn.dataset.path] != null) c.querySelector("textarea").value = typed[btn.dataset.path];
  });
}

async function openTaskSheet() {
  $("#modal-title").textContent = "依頼の状況";
  sheetErrs = taskState.errs.slice();
  markErrSeen(sheetErrs.map((x) => x.f.path));
  renderTaskSheet();
  $("#modal").hidden = false;
  await loadTaskState();
}

// ---- 調べる (リサーチ)
const RS_SIZES = ["10", "20", "all"];
let rsSize = RS_SIZES.includes(localStorage.getItem("brain.rs.size")) ? localStorage.getItem("brain.rs.size") : "10";
let rsPage = 0;

async function renderExplore() {
  await loadTaskState();
  await Promise.all([renderResearchResults(), renderVaultReviewLast()]);
  if ($("#rs-notes").open) renderResearchNotes();
}

/** 最近のリサーチ: 終わった調べ物を新しい順に。いちばん新しい1件だけ答えの冒頭まで出し、残りは1行ずつ */
async function renderResearchResults() {
  const box = $("#research-results");
  const files = doneFiles.filter((f) => isResearchFile(f.name));
  const n = files.length;
  const size = rsSize === "all" ? Math.max(n, 1) : Number(rsSize);
  const pages = Math.max(1, Math.ceil(n / size));
  rsPage = Math.min(Math.max(0, rsPage), pages - 1);
  const start = rsPage * size;
  const slice = files.slice(start, start + size);
  if (!box.children.length) knLoading(box);
  const items = (await Promise.all(slice.map(async (f) => ({ f, d: await readDone(f) }))))
    .filter(({ d }) => d && d.status !== "error" && d.result && (d.result.html_path || d.result.saved_path));
  const row = ({ f, d }, rich) => {
    const r = d.result;
    rsByPath[f.path] = d;
    // 結果のHTMLが無い古い依頼は、Vaultのノートとして開く
    const open = r.html_path ? `data-action="rs-open" data-path="${esc(f.path)}"` : `data-action="open-note" data-path="${esc(r.saved_path)}"`;
    const title = esc(r.title || d.title || "");
    if (!rich) return `<button class="rs-line" ${open}>${rsModeBadge(rsMode(d))}<span class="rs-line-t">${title}</span></button>`;
    return `<div class="card clickable rs-item" ${open}>
      <div class="rs-top">${rsModeBadge(rsMode(d))}<span class="rs-date">${esc(taskWhen(d, f.name))}</span></div>
      <div class="title">${title}</div>
      ${r.answer ? `<div class="rs-answer">${esc(r.answer)}</div>` : ""}
    </div>`;
  };
  const list = items.map((x, i) => row(x, rsPage === 0 && i === 0)).join("");
  const pager =
    n > 10
      ? `<div class="rs-pager">
          <div class="seg tiny" id="rs-size">${RS_SIZES.map((s) => `<button data-action="rs-size" data-s="${s}" class="${s === rsSize ? "active" : ""}">${s === "all" ? "すべて" : s + "件"}</button>`).join("")}</div>
          <div class="rs-nav">
            <button class="text-btn" data-action="rs-page" data-d="-1" ${rsPage === 0 ? "disabled" : ""}>前へ</button>
            <span class="rs-range">${start + 1}–${Math.min(start + size, n)}件 / 全${n}件</span>
            <button class="text-btn" data-action="rs-page" data-d="1" ${rsPage >= pages - 1 ? "disabled" : ""}>次へ</button>
          </div>
        </div>`
      : "";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字
  box.innerHTML = n ? `<div class="rs-list">${list || EMPTY("このページに表示できる結果はありません。")}</div>${pager}` : EMPTY("まだ結果はありません。");
}

/** Vaultの見直し: 前回の結果がノートに残っていれば、開けるようにしておく */
async function renderVaultReviewLast() {
  const out = [];
  for (const [type, label] of [["connect", "ノートの関係"], ["lint", "ノートの点検"]]) {
    const f = doneFiles.find((x) => x.name.endsWith("_" + type + ".json"));
    if (!f) continue;
    const d = await readDone(f);
    const sp = d && d.status !== "error" && d.result && d.result.saved_path;
    if (sp) out.push(`<button class="text-btn" data-action="open-note" data-path="${esc(sp)}">前回の${label}を読む (${esc(taskWhen(d, f.name).slice(0, 10))})</button>`);
  }
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
  $("#vault-review-last").innerHTML = out.join("");
}

/** Vaultのリサーチノート (開いたときだけ読む) */
async function renderResearchNotes() {
  let notes = [];
  try {
    notes = (await GH.listDir(P.research)).filter((f) => f.name.endsWith(".md"));
  } catch {}
  notes.sort((a, b) => (a.name < b.name ? 1 : -1));
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#research-notes").innerHTML =
    notes
      .slice(0, 10)
      .map((f) => {
        const title = f.name.replace(/\.md$/, "");
        return `<div class="card">
        <div class="title clickable" data-action="open-note" data-path="${esc(f.path)}">${esc(title)}</div>
        <div class="actions">
          <button data-action="open-note" data-path="${esc(f.path)}">読む</button>
          <button class="ok" data-action="note-to-audio" data-path="${esc(f.path)}" data-title="${esc(title)}">音声を依頼</button>
          <button class="warn" data-action="delete-file" data-path="${esc(f.path)}" data-label="${esc(title)}">削除</button>
        </div></div>`;
      })
      .join("") || EMPTY("Vaultにリサーチノートはまだありません。");
}

// ---------------------------------------------------------------- リサーチ結果の全画面表示

async function openResearch(path) {
  let d = rsByPath[path];
  try {
    if (!d) d = (await GH.getJSON(path, null)).data;
    const r = (d && d.result) || {};
    if (!r.html_path) return toast("この依頼には結果のファイルがありません。");
    toast("読み込み中…", 1200);
    const html = await GH.getRaw(r.html_path);
    if (html == null) return toast("結果のファイルが見つかりません: " + r.html_path);
    showViewer(d, html);
  } catch (e) {
    toast(e.status === 0 ? "電波がないため、結果を開けません。" : "結果を開けませんでした: " + e.message);
  }
}

/** 調べ方 (簡易版 / 標準版) を選ぶ。次に開いたときも同じものを選んでおく (デザインレビュー⑨) */
function setRsPick(mode) {
  mode = mode === "deep" ? "deep" : "quick";
  localStorage.setItem("rsPick", mode);
  $$(".rs-pick").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
  const go = $("#rs-go");
  if (go) go.dataset.mode = mode;
}
document.addEventListener("DOMContentLoaded", () => setRsPick(localStorage.getItem("rsPick")));
if (document.readyState !== "loading") setRsPick(localStorage.getItem("rsPick"));

let rvDoc = null; // 全画面で開いているリサーチの依頼
function showViewer(d, html) {
  rvDoc = d;
  // 題は本文の最初に大きく出るので、上の帯は画面の名前だけにする (デザインレビュー②)
  $("#rv-title").textContent = "調べた結果";
  const foot = $("#rv-foot");
  const q = rsQuestion(d);
  const quick = rsMode(d) === "quick" && q;
  foot.hidden = false;
  // eslint-disable-next-line no-unsanitized/property -- 差し込む値は esc() 済み
  foot.innerHTML =
    (quick ? `<button class="ghost" data-action="rs-deep" data-q="${esc(q)}">標準版で調べ直す</button>` : "") +
    `<button class="primary" data-action="ex-start" data-k="research" data-id="${esc(d.id || "")}">説明の練習</button>`;
  const fr = $("#rv-frame");
  fr.onload = () => wireViewerFrame(fr);
  fr.srcdoc = html;
  $("#rv").hidden = false;
  document.body.classList.add("rv-open");
  history.pushState({ ...screenState(), rv: true }, "");
}

/** iframe の中のリンクを整える。
 *  - 外の出典は新しいタブで開く
 *  - 「#見出し」へのリンクはページ内で移動 (srcdoc の中では素のままだとアプリ自体を読み込んでしまう) */
function wireViewerFrame(fr) {
  const doc = fr.contentDocument;
  if (!doc) return;
  answerFirst(doc);
  addFollowUpButtons(doc);
  for (const a of doc.querySelectorAll("a[href]")) {
    if (!a.getAttribute("href").startsWith("#")) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  }
  doc.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    const h = a.getAttribute("href");
    if (!h.startsWith("#")) return;
    e.preventDefault();
    let id = h.slice(1);
    try { id = decodeURIComponent(id); } catch {}
    const target = id ? doc.getElementById(id) || doc.getElementsByName(id)[0] : doc.body;
    if (target) target.scrollIntoView({ block: "start" });
  });
}

/** 調べた結果を「答えから」読める並びにする (デザインレビュー②)
 *  - 題の右の「簡易版」の印は、題の上の小さな印にする
 *  - 題のすぐ下の調査条件の囲み (blockquote) と「読んだページ」の節は、末尾の折りたたみ「調査方法と出典」に移す */
function answerFirst(doc) {
  const b = doc.body;
  const h1 = b && b.querySelector("h1");
  if (!h1 || b.dataset.af) return;
  b.dataset.af = "1";
  const st = doc.createElement("style");
  st.textContent = `
    body { padding-left: 20px !important; padding-right: 20px !important; }
    h1 { font-size: 22px !important; line-height: 1.4 !important; margin: 6px 0 16px !important; }
    .af-kicker { margin: 16px 0 0; font-size: 12px; font-weight: 700; color: #b45309; }
    .af-kicker .badge { all: unset; }
    h3 { font-size: 17px !important; margin: 28px 0 8px !important; }
    h3 + p, h3 + ul { font-size: 16px; line-height: 1.7; }
    p, li { line-height: 1.75; }
    details.af-src { margin: 32px 0 24px; padding-top: 12px; border-top: 1px solid #e6e6ea; color: #6e7076; font-size: 13.5px; }
    details.af-src summary { min-height: 44px; display: flex; align-items: center; font-weight: 700; cursor: pointer; }
    details.af-src blockquote { margin: 8px 0; padding: 0; border: 0; background: none; font-size: 13.5px; }`;
  doc.head.appendChild(st);
  const badge = h1.querySelector(".badge");
  if (badge) {
    const k = doc.createElement("p");
    k.className = "af-kicker";
    k.appendChild(badge);
    h1.before(k);
  }
  const det = doc.createElement("details");
  det.className = "af-src";
  const sum = doc.createElement("summary");
  det.appendChild(sum);
  let n = h1.nextElementSibling;
  while (n && n.tagName === "BLOCKQUOTE") { const next = n.nextElementSibling; det.appendChild(n); n = next; }
  let count = 0;
  for (const h of [...b.querySelectorAll("h2, h3")]) {
    if (!/読んだページ|出典|参考文献/.test(h.textContent)) continue;
    const lv = h.tagName;
    let x = h.nextElementSibling;
    const move = [h];
    while (x && !(/^H[1-3]$/.test(x.tagName) && x.tagName <= lv)) { move.push(x); x = x.nextElementSibling; }
    for (const m of move) { count += m.querySelectorAll("li").length; det.appendChild(m); }
  }
  if (det.children.length <= 1) return;
  sum.textContent = count ? `調査方法と出典 (${count}件)` : "調査方法と出典";
  h1.parentElement.appendChild(det);
}

/** 「もっと知るなら」の問いごとに「調べる」ボタンを付ける。
 *  押すと、その問いで簡易版の依頼を積む。元の調査の問いは payload.origin_question に残す。
 *  結果を読み続けられるよう、全画面の表示は閉じない */
function addFollowUpButtons(doc) {
  const b = doc.body;
  if (!b || b.dataset.fu) return;
  b.dataset.fu = "1";
  const items = [];
  for (const h of doc.querySelectorAll("h2, h3")) {
    if (h.textContent.trim() !== "もっと知るなら") continue;
    for (let x = h.nextElementSibling; x && !/^H[1-6]$/.test(x.tagName); x = x.nextElementSibling) {
      items.push(...(x.tagName === "LI" ? [x] : x.querySelectorAll("li")));
    }
  }
  if (!items.length) return;
  const st = doc.createElement("style");
  st.textContent = `
    li.fu-item { margin-bottom: 10px; }
    button.fu-go { display: inline-flex; align-items: center; min-height: 36px; margin: 4px 0 0 8px; padding: 0 14px;
      border: 1px solid #b45309; border-radius: 999px; background: #fff; color: #b45309; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
    button.fu-go:disabled { border-color: #d0d0d6; color: #6e7076; cursor: default; }`;
  doc.head.appendChild(st);
  const origin = rsQuestion(rvDoc);
  const originId = (rvDoc && rvDoc.id) || "";
  for (const li of items) {
    const q = li.textContent.replace(/\s+/g, " ").trim();
    if (!q) continue;
    li.classList.add("fu-item");
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "fu-go";
    btn.textContent = "調べる";
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      if (!confirm("この問いを簡易版で調べますか?数分後に「最近のリサーチ」に結果が出ます。\n\n" + q)) return;
      btn.disabled = true;
      const payload = { question: q, mode: "quick", origin_question: origin, origin_id: originId };
      const task = await createTask("research", q.slice(0, 50), payload, { stay: true });
      // 送れなかったときは端末にためてあり、電波が戻ると送られる。二重に頼まないよう、ボタンは押せないままにする
      btn.textContent = task.queued ? "端末に保存しました" : "依頼しました";
      if (!task.queued) toast("依頼を受け付けました。数分後に「最近のリサーチ」に結果が出ます。", 5000);
    });
    li.appendChild(btn);
  }
}

function closeViewer() {
  $("#rv").hidden = true;
  document.body.classList.remove("rv-open");
  $("#rv-frame").srcdoc = "";
  // 「戻る」以外で閉じた時は、積んだ履歴を今の画面に置き換える
  if (history.state && history.state.rv) history.replaceState(screenState(), "");
}

/** 調べ物を依頼する。mode = quick(今すぐ・簡易)/ deep(今夜・標準) */
function requestResearch(question, mode) {
  return createTask("research", question.slice(0, 50), { question, mode }, {
    msg:
      mode === "deep"
        ? "依頼を受け付けました。PCが問いを書き直すと、画面上に「確認待ち」と出ます。押して問いを確認してください。"
        : "依頼を受け付けました。数分後に「最近のリサーチ」に結果が出ます。",
  });
}

// ---------------------------------------------------------------- 聴く
async function renderLearn() {
  const keys = (await DB.audioKeys()) || [];
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#playlist").innerHTML =
    playlist
      .map((a) => {
        const has = keys.includes(a.file);
        return `<div class="card">
        <div class="title">${esc(a.title)}</div>
        <div class="meta">${fmtTime(a.created)} ・ 約${a.est_minutes}分${has ? " ・ 端末に保存済み" : ""}</div>
        <div class="actions">
          ${has
            ? `<button class="ok" data-action="play" data-file="${esc(a.file)}" data-title="${esc(a.title)}">▶ 再生</button>
               <button data-action="audio-del" data-file="${esc(a.file)}">端末から消す</button>`
            : `<button class="ok" data-action="audio-dl" data-file="${esc(a.file)}" data-title="${esc(a.title)}">ダウンロード</button>`}
          <button data-action="ex-start" data-k="audio" data-id="${esc(a.id)}">説明の練習</button>
          <button class="warn" data-action="audio-delete-all" data-id="${esc(a.id)}" data-file="${esc(a.file)}" data-title="${esc(a.title)}">GitHubからも削除</button>
        </div></div>`;
      })
      .join("") || EMPTY("まだ音声はありません。");
}

// ---- Vaultノートを選んで音声化 ----
let noteTree = null;

async function loadNoteTree() {
  const box = $("#note-list");
  box.innerHTML = `<div class="empty"><span class="spinner"></span>ノートの一覧を読み込んでいます…</div>`;
  try {
    const tree = await GH.getTree();
    noteTree = tree
      .filter(
        (f) =>
          f.type === "blob" &&
          f.path.startsWith(P.vault + "/") &&
          f.path.endsWith(".md") &&
          !/\/(_inbox|00_assets|_archive|_stubs)\//.test(f.path) &&
          !/sync-conflict/.test(f.path)
      )
      .map((f) => ({ path: f.path, name: f.path.split("/").pop().replace(/\.md$/, ""), dir: f.path.split("/").slice(2, -1).join("/") }))
      .sort((a, b) => (a.path < b.path ? 1 : -1));
    await DB.set("noteTree", noteTree);
  } catch {
    noteTree = (await DB.get("noteTree")) || [];
    if (!noteTree.length) {
      // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
      box.innerHTML = EMPTY("ノートの一覧を取得できませんでした。電波がない可能性があります。");
      return;
    }
  }
  renderNoteList("");
}

function renderNoteList(filter) {
  const q = filter.trim().toLowerCase();
  const hits = (noteTree || []).filter((n) => !q || n.name.toLowerCase().includes(q) || n.dir.toLowerCase().includes(q));
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#note-list").innerHTML =
    hits
      .slice(0, 60)
      .map(
        (n) => `<label><input type="checkbox" value="${esc(n.path)}"><div>${esc(n.name)}<div class="np">${esc(n.dir)}</div></div></label>`
      )
      .join("") || EMPTY("該当するノートはありません。");
}

async function downloadAudio(file, title) {
  toast("ダウンロードしています…");
  try {
    const blob = await GH.getBlob(`${P.audioDir}/${file}`);
    await DB.audioSet(file, blob);
    toast(`「${title}」を端末に保存しました`);
    renderLearn();
  } catch (e) {
    toast("ダウンロードできませんでした: " + e.message);
  }
}

async function play(file, title) {
  const blob = await DB.audioGet(file);
  if (!blob) return toast("この音声はまだ端末にありません。先にダウンロードしてください。");
  const a = $("#player-audio");
  if (a._url) URL.revokeObjectURL(a._url);
  a._url = URL.createObjectURL(blob);
  a.src = a._url;
  a.playbackRate = speed;
  $("#player-title").textContent = title;
  $("#player").hidden = false;
  document.body.classList.add("has-player");
  a.play().catch(() => {});
  a.onplay = () => (a.playbackRate = speed);
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title, artist: "Brain", album: "学習音声",
      artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }],
    });
    navigator.mediaSession.setActionHandler("seekbackward", () => (a.currentTime = Math.max(0, a.currentTime - 10)));
    navigator.mediaSession.setActionHandler("seekforward", () => (a.currentTime += 15));
  }
}

// ---------------------------------------------------------------- 以前の練習の結果 (練習の画面は外した。端末の送信待ちに残った結果だけを送る)
function scheduleLocal(srs, grade) {
  const d = new Date();
  if (grade === "again") {
    srs.lapses = (srs.lapses || 0) + 1;
    srs.interval = 0;
    srs.ease = Math.max(1.3, (srs.ease || 2.5) - 0.2);
  } else {
    srs.reps = (srs.reps || 0) + 1;
    if (grade === "easy") srs.ease = Math.min(3.0, (srs.ease || 2.5) + 0.15);
    let base;
    if (!srs.interval) base = grade === "good" ? 1 : 3;
    else base = Math.max(srs.interval + 1, Math.round(srs.interval * (srs.ease || 2.5) * (grade === "easy" ? 1.3 : 1)));
    srs.interval = Math.min(base, 365);
    d.setDate(d.getDate() + srs.interval);
  }
  srs.due = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return srs;
}

/** GitHub上のcards.jsonへSRS結果を反映 (競合に強いread-modify-write) */
async function pushCards(answers) {
  await GH.updateJSON(P.cards, [], (data) => {
    const list = Array.isArray(data) ? data : [];
    for (const a of answers) {
      const card = list.find((c) => c.id === a.id);
      if (!card) continue;
      card.srs = scheduleLocal(card.srs || { reps: 0, ease: 2.5, interval: 0, lapses: 0 }, a.grade);
      card.stats = card.stats || { seen: 0, correct: 0 };
      card.stats.seen++;
      if (a.grade !== "again") card.stats.correct++;
    }
    return list;
  }, `brain: 練習結果 ${answers.length}件`);
}

// ---------------------------------------------------------------- 対話 (Claude Codeへ引き継ぎ)
const THINK_PROMPT = (topic) => `thinking-session スキルを使って、思考セッションを始めてください。

スキルの「手順0: 文脈をロードする」を必ず実行してから最初の問いを出してください。具体的には:
1. vault/メモ/00_索引/_AI_DIGEST.md(全ノートの地図)
2. vault/メモ/_memory/ の全ファイル (過去に確立した原則)
3. vault/メモ/05_セッション/ の直近3件 (前回までの思考の続き)
これらを読まずに始めないでください。

今日考えたいテーマ:
${topic}

読み込みの報告は不要です。①観察した事象の解像度を上げる短い問い (3-6行)から始めてください。`;

async function renderThink() {
  renderPractice();
  renderDrillEntry();
  renderExplain();
  let items = [];
  try {
    const months = (await GH.listDir(P.sessions)).filter((f) => f.type === "dir");
    months.sort((a, b) => (a.name < b.name ? 1 : -1));
    if (months[0]) items = (await GH.listDir(months[0].path)).filter((f) => f.name.endsWith(".md"));
  } catch {}
  items.sort((a, b) => (a.name < b.name ? 1 : -1));
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
  $("#think-list").innerHTML =
    items
      .slice(0, 10)
      .map(
        (f) => `<div class="card clickable" data-action="open-note" data-path="${esc(f.path)}">
        <div class="title">${esc(f.name.replace(/\.md$/, ""))}</div></div>`
      )
      .join("") || EMPTY("まだ思考セッションの記録はありません。");
}

// ---------------------------------------------------------------- 判断の練習 (論理・バイアス・確率。問題は drill.js、記録は端末と brain/drill/log.json)
// 1日10問。うち2問は「手順で解く」問題で、答えたあとに段ごとの解き方と、間違いやすい点、応用を読む。
// 論証とカードと手順で解く問題で間違えた問題は、1日後・3日後・7日後・21日後にもう一度出す。
// 見積もり (anchor)、言い方 (frame)、確信の度合い (calib) は、本人の答えの偏りを集めて、あとで本人に返す。
const DRILL_STEPS = [1, 3, 7, 21];
const DRILL_KIND = { judge: "論証を判定する", card: "確かめるカードを選ぶ", anchor: "数字を見積もる", frame: "選ぶ", guess: "確率を直感で選ぶ", calib: "確信の度合いを付ける", steps: "手順で解く" };
const DRILL_CONF = [50, 70, 90, 99];
let drill = null; // 端末の記録 { seen: {id: {n, ok, step, due, last}}, stats: {キー: {n, ok}}, calib: [], anchors: [], frames: {}, days: {}, unsynced: [] }
// 解いている回 { id, qs, trail, pos, shown, snaps, last }。trail は見せた画面を順に並べたもので、pos がいま見せている画面。
// shown は問題ごとの最後に見せた画面、snaps は問題ごとの、最初に答える直前の記録の控え、last は最後に答えを記録した問題の番号。
// 画面は { i, stage, pick, anchor, hi, frame, tf, cmp, html }。手順で解く問題は ans (答え) と order (選択肢の並び) も持つ
let drillRun = null;
/** いま見せている画面 */
const drillAt = () => drillRun && drillRun.trail[drillRun.pos];
/** 履歴に積む印。前の回の画面と取り違えないよう、回の id を付ける */
const drillKey = () => (drillRun ? drillRun.id + ":" + drillRun.pos : null);

const drillQs = () => (window.DRILL && window.DRILL.questions) || [];
const drillTypes = () => (window.DRILL && window.DRILL.types) || {};
const drillAreas = () => (window.DRILL && window.DRILL.areas) || {};
/** 正答率を集める単位。論証は型、カードは「逆向きの読み替え」(cond)、確率の問題は領域、手順の問題は手順の領域 */
const drillStatKey = (q) => (q.kind === "card" ? "cond" : q.kind === "judge" ? q.type : q.kind === "steps" ? "s:" + q.area : q.kind === "calib" ? "a:calib" : "a:" + q.area);
function dayAdd(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const shuf = (a) => a.map((x) => [Math.random(), x]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);

async function drillLoad() {
  if (!drill) drill = (await DB.get("drill")) || {};
  for (const [k, v] of Object.entries({ seen: {}, stats: {}, exDays: {}, marks: {}, calib: [], anchors: [], frames: {}, days: {}, unsynced: [] })) if (!drill[k]) drill[k] = v;
  return drill;
}
const drillSave = () => DB.set("drill", drill);

/** 今日の10問を選ぶ。手順で解く2問を先頭に置き、残りの8問 (復習、言い方、見積もり、確信、カード、確率、論証) は並びを混ぜる */
function drillPick() {
  const qs = drillQs(), t = today(), s = drill.seen;
  const by = (k) => qs.filter((q) => q.kind === k);
  const older = (a, b) => ((s[a.id] ? s[a.id].last : "") < (s[b.id] ? s[b.id].last : "") ? -1 : 1);
  // 手順で解く: 前に解いた日が古い領域から2つ。領域の中では、まだ出していないもの、無ければ前に出した日が古いもの
  const st = by("steps");
  const lastOf = (area) => st.filter((q) => q.area === area && s[q.id]).map((q) => s[q.id].last).sort().pop() || "";
  const areas = shuf([...new Set(st.map((q) => q.area))]).sort((a, b) => (lastOf(a) < lastOf(b) ? -1 : 1)).slice(0, 2);
  // 期限の来た復習があれば、先に入れる
  const due = st.filter((q) => s[q.id] && s[q.id].due && s[q.id].due <= t).sort((a, b) => (s[a.id].due < s[b.id].due ? -1 : 1));
  const head = [...new Set([...due, ...areas.map((a) => shuf(st.filter((q) => q.area === a)).sort(older)[0])])].slice(0, 2);
  const out = [];
  const add = (q) => { if (q && out.length < 8 && !out.includes(q)) out.push(q); };
  // 期限の来た復習を3問まで
  qs.filter((q) => (q.kind === "judge" || q.kind === "card") && s[q.id] && s[q.id].due && s[q.id].due <= t)
    .sort((a, b) => (s[a.id].due < s[b.id].due ? -1 : 1))
    .slice(0, 3)
    .forEach(add);
  // 言い方: 1回目から1日以上たったものの2回目を先に。無ければ、まだ出していないもの
  const fr = by("frame");
  add(fr.find((q) => { const f = drill.frames[q.id]; return f && !f.second && f.first.d < t; }) || shuf(fr.filter((q) => !drill.frames[q.id]))[0]);
  // 見積もり: 答えを覚えると測れなくなるので、まだ出していないものだけ
  const used = new Set(drill.anchors.map((a) => a.id));
  add(shuf(by("anchor").filter((q) => !used.has(q.id)))[0]);
  // 確信の度合い: 答えを覚えると測れなくなるので、まだ出していないものだけ
  add(shuf(by("calib").filter((q) => !s[q.id]))[0]);
  // カード: まだ出していないもの
  add(shuf(by("card").filter((q) => !s[q.id]))[0]);
  // 確率を直感で選ぶ: 2問。まだ出していないもの、無ければ前に出した日が古いもの
  shuf(by("guess")).sort(older).slice(0, 2).forEach(add);
  // 論証: まだ出していないもの。尽きたら、前に出した日が古いもの
  shuf(by("judge").filter((q) => !s[q.id])).forEach(add);
  by("judge").filter((q) => s[q.id]).sort(older).forEach(add);
  return [...head.filter(Boolean), ...shuf(out)];
}

/** 出した日を残す (復習の期限は付けない問題) */
function drillTouch(q) {
  const r = drill.seen[q.id] || { n: 0, ok: 0, step: -1 };
  r.n++;
  r.last = today();
  drill.seen[q.id] = r;
}
function drillStat(q, ok) {
  const k = drillStatKey(q);
  const st = drill.stats[k] || { n: 0, ok: 0 };
  st.n++;
  if (ok) st.ok++;
  drill.stats[k] = st;
}

/** 正誤を出す問題の記録。間違えたら1日後から出し直し、正解が続くと間隔を空ける */
function drillMark(q, ok) {
  const r = drill.seen[q.id] || { n: 0, ok: 0, step: -1 };
  r.n++;
  if (ok) r.ok++;
  r.last = today();
  if (!ok) { r.step = 0; r.due = dayAdd(DRILL_STEPS[0]); }
  else if (r.due) { r.step++; r.due = r.step < DRILL_STEPS.length ? dayAdd(DRILL_STEPS[r.step]) : null; }
  drill.seen[q.id] = r;
  drillStat(q, ok);
}

/** 答える前の記録 (snap) に戻す。言語化の練習の記録と、まだ送っていないほかの答えは今のものを残す */
function drillUndo(q, snap) {
  const un = drill.unsynced, top = un[un.length - 1];
  return { ...JSON.parse(snap), exDays: drill.exDays, marks: drill.marks, unsynced: top && top.id === q.id ? un.slice(0, -1) : [...un] };
}

/** 答えを記録し、解説の画面へ進む。mark は問題の種類ごとの記録。
 *  答え直しは、最後に答えた問題なら記録を置き換える。それより前の問題なら、あとの問題の記録を消さないよう、解説だけを見せて記録は変えない */
function drillRecord(q, ok, ans, mark) {
  const { i } = drillAt(), { snaps, last } = drillRun, keep = drill, t = today();
  const old = !!snaps[i] && last !== i;
  if (snaps[i]) drill = drillUndo(q, snaps[i]);
  else snaps[i] = JSON.stringify(drill);
  const doneBefore = pDone(t);
  mark();
  const day = drill.days[t] || { n: 0, sc: 0, ok: 0 };
  day.n++;
  if (ok != null) { day.sc++; if (ok) day.ok++; }
  drill.days[t] = day;
  drill.unsynced.push({ d: t, id: q.id, kind: q.kind, ok, ans });
  const html = drillFeedbackHtml(q, ok);
  if (old) drill = keep;
  else {
    drillRun.last = i;
    practiceCheck(doneBefore);
    drillSave();
  }
  drillGo({ stage: "done", html });
}

async function drillFlush() {
  if (!drill || !drill.unsynced.length) return;
  const entries = drill.unsynced;
  drill.unsynced = [];
  await drillSave();
  queueOrRun({ kind: "drillLog", entries }); // 送れないときは送信待ちの列に入り、電波が戻ると送られる
}
async function pushDrillLog(job) {
  await GH.updateJSON(P.drillLog, [], (d) => (Array.isArray(d) ? d : []).concat(job.entries), `brain: 判断の練習 ${job.entries.length}問`);
}

async function drillStart() {
  await drillLoad();
  if (!drillQs().length) return toast("問題を読み込めませんでした。");
  drillFlush();
  const qs = drillPick(), first = drillPrepare(qs[0], 0);
  drillRun = { id: Date.now(), qs, trail: [first], pos: 0, shown: { 0: first }, snaps: {}, last: -1 };
  switchView("drill");
  window.scrollTo(0, 0);
}

/** 「内側ならば外側」を、入れ子の楕円で描く。names は外側から内側の順 */
function drillVenn(names) {
  if (!names || names.length < 2) return "";
  const shapes = names
    .map((n, i) => {
      const cy = 92 + i * 14, rx = 150 - i * 46, ry = 84 - i * 24;
      return `<ellipse class="dk-v${i}" cx="160" cy="${cy}" rx="${rx}" ry="${ry}"/><text x="160" y="${cy - ry + 20}" text-anchor="middle">${esc(n)}</text>`;
    })
    .join("");
  return `<figure class="dk-venn"><svg viewBox="0 0 320 184" role="img" aria-label="集まりの図">${shapes}</svg>
    <figcaption>内側の集まりに入るものは、必ず外側の集まりにも入ります。外側に入っていても、内側に入るとは限りません。</figcaption></figure>`;
}

function drillAnchorStats() {
  const hi = drill.anchors.filter((a) => a.hi), lo = drill.anchors.filter((a) => !a.hi);
  const g = (arr) => Math.exp(arr.reduce((s, a) => s + Math.log(Math.max(a.est, 1e-6) / a.truth), 0) / arr.length);
  if (hi.length < 2 || lo.length < 2) {
    return `高い数字と低い数字を、それぞれ2問以上見積もると、見積もりが最初に見た数字にどれだけ近づいたかを出します。今は高い数字が${hi.length}問、低い数字が${lo.length}問です。`;
  }
  return `これまでの見積もり${hi.length + lo.length}問のうち、高い数字を見た${hi.length}問では、見積もりは正解の平均${g(hi).toFixed(2)}倍でした。低い数字を見た${lo.length}問では、平均${g(lo).toFixed(2)}倍でした。2つの倍率の差が大きいほど、見積もりは最初に見た数字に近づいています。`;
}

/** 確信の度合いごとに、付けた確率と当たった割合を並べる */
function drillCalibStats() {
  const rows = DRILL_CONF.map((c) => {
    const xs = drill.calib.filter((x) => x.conf === c);
    if (!xs.length) return "";
    const k = xs.filter((x) => x.ok).length;
    return `${c}%と付けた${xs.length}問のうち、当たったのは${k}問 (${Math.round((k / xs.length) * 100)}%) でした。`;
  }).filter(Boolean);
  return rows.join("") + "付けた確率と当たった割合が近いほど、自信の付け方が正確です。90%や99%と付けた問題の当たった割合が付けた数字より低ければ、自信を持ちすぎています。";
}

const drillTable = (t) => (t ? `<table class="dk-table">${t.map((row, ri) => `<tr>${row.map((c) => (ri === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join("")}</tr>`).join("")}</table>` : "");
const drillAreaQ = (q) => {
  const a = drillAreas()[q.area];
  return a && a.q ? `<p class="dk-area">${esc(a.name)}の問い: ${esc(a.q)}</p>` : "";
};

// ---- 手順で解く。問題文を読み、最後の段の答えだけを出す。答えたあとに、使う考え方、段ごとの解き方、
//      間違いやすい点、応用の順に解説を出す。間違えた問題は、論証と同じ間隔 (1日後・3日後・7日後・21日後) で出し直す

/** 入れた数字を読む。全角の数字、カンマ、「約」、単位は外す */
function drillNum(s) {
  const t = String(s || "")
    .replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[,，\s約%％人件個社円万倍]/g, "");
  const v = Number(t);
  return t !== "" && Number.isFinite(v) ? v : null;
}
const drillNumOk = (inp, v) => v != null && Math.abs(v - inp.ans) <= (inp.tol != null ? inp.tol : Math.max(Math.abs(inp.ans) * 0.05, 0.01));
const drillStepOk = (st, a) => (st.inputs ? Array.isArray(a) && st.inputs.every((inp, j) => drillNumOk(inp, a[j])) : a === st.answer);
const drillStepAns = (st) => (st.inputs ? st.inputs.map((inp) => `${inp.label}: ${inp.ans.toLocaleString()}${inp.unit}`).join("、") : st.options[st.answer]);
const drillStepMine = (st, a) => (st.inputs ? st.inputs.map((inp, j) => `${inp.label}: ${a && a[j] != null ? a[j].toLocaleString() : "空欄"}${inp.unit}`).join("、") : st.options[a]);
const drillLast = (q) => q.steps[q.steps.length - 1];
/** 答える問い。領域に ask があればそれを、無ければ最後の段の見出しから番号を外して出す */
function drillAsk(q) {
  const a = drillAreas()[q.area], st = drillLast(q);
  return a.ask || (st.h || a.steps[q.steps.length - 1]).replace(/^[①-⑳]\s*/, "");
}

function drillStepsQuestionHtml(q) {
  const r = drillAt(), st = drillLast(q);
  const body = st.inputs
    ? `${st.inputs.map((inp, j) => `<label class="dk-num"><span>${esc(inp.label)}</span><input id="drill-num-${j}" type="text" inputmode="decimal" autocomplete="off"><b>${esc(inp.unit)}</b></label>`).join("")}<button class="primary ex-go" data-action="drill-num">答える</button>`
    : `<div class="dk-opts">${r.order.map((i) => `<button class="dk-opt" data-action="drill-step" data-i="${i}">${esc(st.options[i])}</button>`).join("")}</div>`;
  return `<p class="dk-text">${esc(q.text)}</p><p class="dk-q">${esc(drillAsk(q))}</p>${body}`;
}

function drillStepsFeedbackHtml(q, ok) {
  const r = drillAt(), a = drillAreas()[q.area], st = drillLast(q);
  const mine = ok ? `<p class="dk-why">答え: ${esc(drillStepAns(st))}</p>` : `<p class="dk-why">あなたの答え: ${esc(drillStepMine(st, r.ans))}<br>正しい答え: ${esc(drillStepAns(st))}</p>`;
  const steps = q.steps
    .map((s, k) => `<div class="dk-step"><p class="dk-step-h">${esc(s.h || a.steps[k])}</p><p class="dk-step-a">${esc(drillStepAns(s))}</p><p class="dk-step-n">${esc(s.note)}</p></div>`)
    .join("");
  const sec = (h, t) => (t ? `<h3 class="dk-sec">${esc(h)}</h3><p class="dk-why">${esc(t)}</p>` : "");
  return `<p class="dk-verdict ${ok ? "ok" : "ng"}">${ok ? "正解です" : "不正解です"}</p>${mine}<p class="dk-text">${esc(q.text)}</p>
    ${sec("使う考え方", a.idea)}<h3 class="dk-sec">解き方</h3>${steps}${sec("間違いやすい点", q.trap)}${sec("応用", q.more)}
    <h3 class="dk-sec">分からないところを聞く</h3><textarea id="drill-ask" rows="3" placeholder="例: Φ(z) はどうやって求めるのか"></textarea>
    <button class="dk-ask" data-action="drill-ask">Claude に聞く</button>`;
}

/** 解説について Claude に聞く。調べて出典を付けて答えるよう頼む文を作り、コピーしてから claude.ai を開く。
 *  URL には問題と答えと質問だけを入れる (長い解説は URL に入りきらないので、コピーした全文で渡す) */
async function drillAskClaude(q) {
  const ask = (($("#drill-ask") || {}).value || "").trim();
  if (!ask) return toast("分からないところを書いてください。");
  const a = drillAreas()[q.area], st = drillLast(q);
  const head = `判断の練習 (確率と論理の問題) の解説について質問します。ウェブで調べ、答えの根拠には出典 (書名か URL) を付けてください。出典の無い説明は「出典なし」と書き分けてください。計算は式と途中の数字をすべて書いてください。\n\n問題: ${q.text}\n正しい答え: ${drillStepAns(st)}\n\n質問: ${ask}`;
  const full = `${head}\n\n参考: アプリに出ている解説\n${a.idea || ""}\n${q.steps.map((s, k) => `${s.h || a.steps[k]}\n${drillStepAns(s)}\n${s.note}`).join("\n")}\n間違いやすい点: ${q.trap || ""}\n応用: ${q.more || ""}`;
  let copied = true;
  try { await navigator.clipboard.writeText(full); } catch { copied = false; }
  window.open("https://claude.ai/new?q=" + encodeURIComponent(head), "_blank", "noopener");
  toast(copied ? "質問を入れて Claude を開きました。解説の全文もコピーしてあります。必要なら貼り付けてください。" : "質問を入れて Claude を開きました。", 6000);
}

function drillStepsAction(a, el) {
  const r = drillAt(), q = drillRun.qs[r.i], st = drillLast(q);
  if (a === "drill-step") r.ans = Number(el.dataset.i);
  else {
    const vals = st.inputs.map((_, j) => drillNum(($(`#drill-num-${j}`) || {}).value));
    if (vals.some((v) => v == null)) return toast("数字を入れてください。");
    r.ans = vals;
  }
  const ok = drillStepOk(st, r.ans);
  drillRecord(q, ok, { ans: r.ans }, () => drillMark(q, ok));
}

function drillQuestionHtml(q) {
  const r = drillAt();
  if (q.kind === "steps") return drillStepsQuestionHtml(q);
  if (q.kind === "guess") {
    return `<p class="dk-text">${esc(q.q)}</p><p class="dk-q">計算はせずに、直感で選んでください。</p>
      <div class="dk-opts">${q.options.map((o, i) => `<button class="dk-opt" data-action="drill-guess" data-i="${i}">${esc(o)}</button>`).join("")}</div>`;
  }
  if (q.kind === "calib") {
    if (r.stage === "conf") {
      return `<p class="dk-text">${esc(q.text)}</p><p class="dk-q">「${r.tf ? "正しい" : "誤り"}」と答えました。この答えが当たっている確率は、どのくらいだと思いますか。</p>
        <div class="dk-conf">${DRILL_CONF.map((c) => `<button class="dk-ans" data-action="drill-conf" data-c="${c}">${c}%</button>`).join("")}</div>
`;
    }
    return `<p class="dk-q">次の文は、正しいですか、誤りですか。</p><p class="dk-text">${esc(q.text)}</p>
      <div class="dk-two"><button class="dk-ans" data-action="drill-tf" data-v="1">正しい</button><button class="dk-ans" data-action="drill-tf" data-v="0">誤り</button></div>`;
  }
  if (q.kind === "judge") {
    if (r.stage === "type") {
      return `<p class="dk-text">${esc(q.text)}</p><p class="dk-q">どの誤りですか。</p>
        <div class="dk-types">${Object.entries(drillTypes())
          .map(([k, t]) => `<button class="dk-type" data-action="drill-type" data-t="${esc(k)}"><b>${esc(t.name)}</b><small>${esc(t.hint)}</small></button>`)
          .join("")}</div>`;
    }
    return `<p class="dk-text">${esc(q.text)}</p><p class="dk-q">この根拠から、結論は言えますか。</p>
      <div class="dk-two"><button class="dk-ans" data-action="drill-judge" data-v="1">言える</button><button class="dk-ans" data-action="drill-judge" data-v="0">言えない</button></div>`;
  }
  if (q.kind === "card") {
    return `<p class="dk-q">次のルールが守られているかを確かめます。裏を見る必要があるカードを、すべて選んでください。</p>
      <p class="dk-text">${esc(q.rule)}</p>
      <div class="dk-cards">${q.cards
        .map((c, i) => `<button class="dk-card${r.pick.includes(i) ? " on" : ""}" data-action="drill-card" data-i="${i}" aria-pressed="${r.pick.includes(i)}">${esc(c)}</button>`)
        .join("")}</div>
      <button class="primary ex-go" data-action="drill-card-go"${r.pick.length ? "" : " disabled"}>このカードの裏を見る</button>`;
  }
  if (q.kind === "anchor") {
    if (r.stage === "est") {
      return `<p class="dk-text">${esc(q.q)}</p><p class="dk-q">あなたの見積もりを、数字で入れてください。</p>
        <div class="dk-est"><input id="drill-est" type="number" inputmode="decimal" min="0" step="any" aria-label="見積もり"><span>${esc(q.unit)}</span></div>
        <button class="primary ex-go" data-action="drill-est-go">この数字で答える</button>`;
    }
    return `<p class="dk-q">最初に、次の数字を見てください。</p><p class="dk-anchor">${esc(String(r.anchor))} ${esc(q.unit)}</p>
      <p class="dk-text">${esc(q.q)}</p><p class="dk-q">答えは、この数字より多いと思いますか、少ないと思いますか。</p>
      <div class="dk-two"><button class="dk-ans" data-action="drill-cmp" data-v="more">多い</button><button class="dk-ans" data-action="drill-cmp" data-v="less">少ない</button></div>`;
  }
  if (q.kind === "frame") {
    const f = q[r.frame];
    return `<p class="dk-text">${esc(f.text)}</p>
      <div class="dk-two">${f.options.map((o, i) => `<button class="dk-ans" data-action="drill-frame" data-o="${i}">${esc(o)}</button>`).join("")}</div>`;
  }
  return "";
}

function drillFeedbackHtml(q, ok) {
  const types = drillTypes();
  const r = drillAt();
  if (q.kind === "steps") return drillStepsFeedbackHtml(q, ok);
  if (q.kind === "guess") {
    return `<p class="dk-verdict ${ok ? "ok" : "ng"}">${ok ? "正解です" : "不正解です"}</p>${drillAreaQ(q)}
      <p class="dk-text">${esc(q.q)}</p><p class="dk-right">正しい答え: ${esc(q.options[q.answer])}</p>
      ${drillTable(q.table)}<p class="dk-why">${esc(q.why)}</p>`;
  }
  if (q.kind === "calib") {
    const c = drill.calib[drill.calib.length - 1];
    return `<p class="dk-verdict ${ok ? "ok" : "ng"}">${ok ? "当たりました" : "外れました"}</p>${drillAreaQ({ area: "calib" })}
      <p class="dk-text">${esc(q.text)}</p><p class="dk-right">正しい答え: ${q.truth ? "正しい" : "誤り"}。あなたは${c.conf}%の自信で「${r.tf ? "正しい" : "誤り"}」と答えました。</p>
      <p class="dk-why">${esc(q.why)}</p><p class="dk-why">${esc(drillCalibStats())}</p>`;
  }
  if (q.kind === "judge") {
    const right = q.valid ? "言える" : `言えない (型: ${types[q.type] ? types[q.type].name : ""})`;
    return `<p class="dk-verdict ${ok ? "ok" : "ng"}">${ok ? "正解です" : "不正解です"}</p>
      <p class="dk-text">${esc(q.text)}</p>
      <p class="dk-right">正しい答え: ${esc(right)}</p>
      ${q.bias ? `<p class="dk-bias">関係するバイアス: ${esc(q.bias)}</p>` : ""}
      ${drillVenn(q.venn)}<p class="dk-why">${esc(q.why)}</p>`;
  }
  if (q.kind === "card") {
    return `<p class="dk-verdict ${ok ? "ok" : "ng"}">${ok ? "正解です" : "不正解です"}</p>
      <p class="dk-text">${esc(q.rule)}</p>
      <p class="dk-right">裏を見るカード: ${esc(q.answer.map((i) => q.cards[i]).join("、"))}</p>
      <p class="dk-why">${esc(q.why)}</p>`;
  }
  if (q.kind === "anchor") {
    const a = drill.anchors[drill.anchors.length - 1];
    return `<p class="dk-verdict">記録しました</p><p class="dk-text">${esc(q.q)}</p>
      <p class="dk-right">正解: ${esc(String(q.truth))} ${esc(q.unit)}。あなたの見積もり: ${esc(String(a.est))} ${esc(q.unit)}。</p>
      <p class="dk-why">最初に見せた ${esc(String(a.anchor))} ${esc(q.unit)} は、正解の${a.hi ? "約3倍" : "約3分の1"}にした数字です。高い数字と低い数字を交互に見せて、見積もりが見せた数字の側にずれるかを、回を重ねて測ります。</p>
      <p class="dk-why">${esc(drillAnchorStats())}</p>`;
  }
  if (q.kind === "frame") {
    const f = drill.frames[q.id];
    if (!f.second) {
      return `<p class="dk-verdict">記録しました</p>
`;
    }
    const pick = (x) => q[x.v].options[x.ans];
    const same = pick(f.first) === pick(f.second);
    const word = (v) => (v === "gain" ? "得をする言い方" : "損をする言い方");
    return `<p class="dk-verdict">${same ? "言い方が変わっても、同じ答えでした" : "言い方を変えただけで、答えが変わりました"}</p>
      <p class="dk-right">${esc(f.first.d)} に${esc(word(f.first.v))}で出したときは「${esc(pick(f.first))}」、今日${esc(word(f.second.v))}で出したときは「${esc(pick(f.second))}」を選びました。</p>
      <p class="dk-q">得をする言い方</p><p class="dk-text">${esc(q.gain.text)}</p>
      <p class="dk-q">損をする言い方</p><p class="dk-text">${esc(q.loss.text)}</p>
      <p class="dk-why">${esc(q.why)}</p>`;
  }
  return "";
}

function drillDraw() {
  const root = $("#drill-body");
  if (!root) return;
  const r = drillAt();
  if (!r) {
    root.innerHTML = `<button class="primary ex-go" data-action="drill-start">練習を始める</button>`;
    return;
  }
  const q = drillRun.qs[r.i];
  const head = `<div class="dk-head"><span class="dk-kind">${esc(DRILL_KIND[q.kind] || "")}</span><span class="dk-count">${r.i + 1}問目</span></div>`;
  const body = r.stage === "done"
    ? r.html + `<button class="primary ex-go" data-action="drill-next">次の問題へ</button><button class="text-btn dk-redo" data-action="drill-redo">答え直す</button>`
    : drillQuestionHtml(q);
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字
  root.innerHTML = head + `<section class="dk-box">${body}</section>`;
}

/** 問題の最初の画面を作る。見積もりは最初の数字を、言い方はどちらの言い方で出すかを決める */
function drillPrepare(q, i) {
  const r = { i, stage: "ask", pick: [] };
  if (q.kind === "steps") {
    const st = drillLast(q);
    r.ans = null;
    r.order = st.options ? shuf(st.options.map((_, k) => k)) : [];
  }
  if (q.kind === "anchor") {
    const nh = drill.anchors.filter((a) => a.hi).length, nl = drill.anchors.length - nh;
    r.hi = nh === nl ? Math.random() < 0.5 : nh < nl;
    r.anchor = r.hi ? Math.round(q.truth * 3) : Math.max(1, Math.round(q.truth / 3));
  }
  if (q.kind === "frame") {
    const f = drill.frames[q.id];
    r.frame = f ? (f.first.v === "gain" ? "loss" : "gain") : Math.random() < 0.5 ? "gain" : "loss";
  }
  return r;
}

/** 次の画面へ進む。「戻る」で1つ前の画面に戻れるよう履歴に積む */
function drillGo(change) {
  const r = drillRun, next = { ...drillAt(), ...change };
  r.trail = [...r.trail.slice(0, r.pos + 1), next];
  r.pos++;
  r.shown[next.i] = next;
  navPush();
  drillDraw();
  window.scrollTo(0, 0);
}

/** 履歴の印 (drillKey) の画面が、いまの回に残っていれば、その番号を返す。無ければ -1 */
function drillFind(key) {
  const [id, pos] = String(key || "").split(":").map(Number);
  return drillRun && drillRun.id === id && drillRun.trail[pos] ? pos : -1;
}

async function drillAction(a, el) {
  const r = drillAt();
  const q = r && drillRun.qs[r.i];
  if (a === "drill-start") return drillStart();
  if (a === "drill-end") { drillRun = null; drillFlush(); switchView("think"); window.scrollTo(0, 0); return; }
  if (!q) return;
  if (a === "drill-judge") {
    const v = el.dataset.v === "1";
    if (v !== q.valid) return drillRecord(q, false, { v }, () => drillMark(q, false));
    if (q.valid) return drillRecord(q, true, { v }, () => drillMark(q, true));
    return drillGo({ stage: "type" });
  }
  if (a === "drill-type") {
    const ok = el.dataset.t === q.type;
    return drillRecord(q, ok, { v: false, t: el.dataset.t }, () => drillMark(q, ok));
  }
  if (a === "drill-card") {
    const i = Number(el.dataset.i);
    r.pick = r.pick.includes(i) ? r.pick.filter((x) => x !== i) : [...r.pick, i];
    return drillDraw();
  }
  if (a === "drill-card-go") {
    const ok = r.pick.length === q.answer.length && q.answer.every((i) => r.pick.includes(i));
    return drillRecord(q, ok, { pick: [...r.pick].sort() }, () => drillMark(q, ok));
  }
  if (a === "drill-guess") {
    const i = Number(el.dataset.i), ok = i === q.answer;
    return drillRecord(q, ok, { i }, () => { drillTouch(q); drillStat(q, ok); });
  }
  if (a === "drill-tf") return drillGo({ stage: "conf", tf: el.dataset.v === "1" });
  if (a === "drill-conf") {
    const conf = Number(el.dataset.c), ok = r.tf === q.truth;
    return drillRecord(q, ok, { tf: r.tf, conf }, () => {
      drill.calib.push({ id: q.id, d: today(), conf, ok });
      drillTouch(q);
      drillStat(q, ok);
    });
  }
  if (q.kind === "steps" && r.stage !== "done" && (a === "drill-step" || a === "drill-num")) return drillStepsAction(a, el);
  if (a === "drill-ask") return drillAskClaude(q);
  if (a === "drill-cmp") { drillGo({ stage: "est", cmp: el.dataset.v }); const inp = $("#drill-est"); if (inp) inp.focus(); return; }
  if (a === "drill-est-go") {
    const est = Number(($("#drill-est") || {}).value);
    if (!(est > 0)) return toast("0より大きい数字を入れてください。");
    return drillRecord(q, null, { hi: r.hi, anchor: r.anchor, cmp: r.cmp, est }, () =>
      drill.anchors.push({ id: q.id, d: today(), hi: r.hi, anchor: r.anchor, cmp: r.cmp, est, truth: q.truth }));
  }
  if (a === "drill-frame") {
    const x = { v: r.frame, ans: Number(el.dataset.o), d: today() };
    return drillRecord(q, null, x, () => {
      const f = drill.frames[q.id];
      if (f) f.second = x; else drill.frames[q.id] = { first: x };
    });
  }
  // 同じ問題をもう一度出す。記録は、答えたときに置き換える
  if (a === "drill-redo") return drillGo({ ...drillPrepare(q, r.i), hi: r.hi, anchor: r.anchor, frame: r.frame });
  if (a === "drill-next") {
    const { qs, shown } = drillRun, i = r.i + 1;
    // 10問の区切りは無い。出し終えたら、次の問題を選び足す
    if (i >= qs.length) qs.push(...drillPick().filter((x) => x !== qs[qs.length - 1]));
    // 「戻る」で前の問題に戻っていたときは、次の問題を最後に見た画面で出す
    drillGo(shown[i] || drillPrepare(qs[i], i));
  }
}

// ---------------------------------------------------------------- 練習のカレンダー (考えるタブの一番上)
// 判断の練習で解いた問題の数 (drill.days) と、言語化の練習を始めた回数 (drill.exDays) を、今月のカレンダーに出す。
// 1日の目標を両方達成した日に色を付け、続いた日数を数える。1週間に1日までは、休んでも続いた日数は切れない
// (習慣の研究 Lally ほか 2010 で、1日やらない日があっても習慣の身につき方はほとんど変わらなかったため)。
const PRACTICE_GOAL = { j: 1, e: 1 }; // 1日の目標。判断の練習の問題数と、言語化の練習の回数。続けられるようになったら上げる
const STREAK_MARKS = [7, 30, 100];
const pj = (d) => (drill.days[d] ? drill.days[d].n : 0);
const pe = (d) => drill.exDays[d] || 0;
const pDone = (d) => pj(d) >= PRACTICE_GOAL.j && pe(d) >= PRACTICE_GOAL.e;

/** 続いた日数。今日がまだ達成していなければ昨日から数える。休んだ日は数に入れず、休みが7日以内に2回あったら切れる */
function practiceStreak() {
  let n = 0, lastMiss = null;
  for (let k = pDone(today()) ? 0 : 1; k < 3650; k++) {
    const d = dayAdd(-k);
    if (pDone(d)) { n++; continue; }
    if (lastMiss != null && k - lastMiss < 7) break;
    lastMiss = k;
  }
  return n;
}

/** 練習の数が増えたあとに呼ぶ。目標の達成、続いた日数の記念、1日の最高記録を知らせる */
function practiceCheck(doneBefore) {
  const t = today(), msgs = [];
  if (!doneBefore && pDone(t)) {
    const s = practiceStreak();
    msgs.push(`今日の目標を達成しました。${s}日続いています。`);
    for (const k of STREAK_MARKS) if (s >= k && !drill.marks[k]) { drill.marks[k] = t; msgs.push(`${k}日続きました。カレンダーに印を付けました。`); }
  }
  if (pj(t) > (drill.best || 0)) {
    if (drill.best && drill.bestDay !== t) msgs.push(`1日に解いた問題の数が、これまでで一番多くなりました (${pj(t)}問)。`);
    drill.best = pj(t);
    drill.bestDay = t;
  }
  drillSave();
  if (msgs.length) toast(msgs.join(""), 5000);
}

async function renderPractice() {
  const root = $("#practice-cal");
  if (!root) return;
  await drillLoad();
  const t = today(), [y, m] = t.split("-").map(Number);
  const pad = new Date(y, m - 1, 1).getDay(), last = new Date(y, m, 0).getDate();
  const cells = Array.from({ length: pad }, () => `<div class="cal-c cal-x"></div>`);
  for (let d = 1; d <= last; d++) {
    const ds = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const j = pj(ds), e = pe(ds);
    cells.push(`<div class="cal-c${pDone(ds) ? " done" : ""}${ds === t ? " today" : ""}"><b>${d}</b><span>${j ? `判${j}` : ""}</span><span>${e ? `言${e}` : ""}</span></div>`);
  }
  const marks = STREAK_MARKS.filter((k) => drill.marks[k]).map((k) => `<span class="cal-badge">${k}日</span>`).join("");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は数値と固定文字だけ
  root.innerHTML = `<section class="cal">
    <div class="help-row cal-top"><span class="cal-mon">${m}月</span><span class="cal-streak">${practiceStreak()}日続いています</span>${marks}<button class="help-q" data-action="help" aria-label="カレンダーの説明を見る" aria-expanded="false">?</button></div>
    <p class="help-text" hidden>「判」は判断の練習で解いた問題の数、「言」は言語化の練習をした回数です。両方を${PRACTICE_GOAL.j}回ずつした日に色が付きます。1週間に1日までは、休んでも続いた日数は切れません。7日、30日、100日続くと印が付きます。</p>
    <div class="cal-g">${"日月火水木金土".split("").map((w) => `<i>${w}</i>`).join("")}${cells.join("")}</div></section>`;
}

/** 見出しと「?」の印。説明は、印を押したときだけ出す (画面には、本人がすることだけを書く) */
const helpHead = (title, text) =>
  `<div class="help-row"><h2 class="ex-today-h">${esc(title)}</h2><button class="help-q" data-action="help" aria-label="${esc(title)}の説明を見る" aria-expanded="false">?</button></div><p class="help-text" hidden>${esc(text)}</p>`;

/** 考えるタブの入口。今日解いた数と、型ごとの正答率を出す */
async function renderDrillEntry() {
  const root = $("#drill-entry");
  if (!root) return;
  await drillLoad();
  const cell = (st) => (st && st.n ? `${st.n}問中${st.ok}問 (${Math.round((st.ok / st.n) * 100)}%)` : "まだ解いていません");
  const rows = Object.entries(drillTypes())
    .map(([k, t]) => `<tr><th>${esc(t.name)}</th><td>${cell(drill.stats[k])}</td></tr>`)
    .join("");
  // 確率の領域と手順は、解いたものだけを出す
  const more = Object.entries(drillAreas())
    .flatMap(([k, a]) => {
      const out = [];
      if (drill.stats["a:" + k]) out.push(`<tr><th>${esc(a.name)}</th><td>${cell(drill.stats["a:" + k])}</td></tr>`);
      if (drill.stats["s:" + k]) out.push(`<tr><th>手順で解く (${esc(a.name)})</th><td>${cell(drill.stats["s:" + k])}</td></tr>`);
      return out;
    })
    .join("");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字
  root.innerHTML = `<section class="ex-today dk-entry">${helpHead("判断の練習", "論理の型、バイアス、確率の問題を、やめるまで出します。下の「考える」を押すと、いつでもやめられます。最初の2問は、確率と論理の計算問題です。答えたあとに、使う考え方、解き方、間違いやすい点、応用を読みます。解説で分からないところは、Claude に聞けます。")}
    <button class="primary ex-go" data-action="drill-start">練習を始める</button>
    <details class="dk-stats"><summary>型と領域ごとの正答率 (これまでの合計)</summary><table>${rows}${more}</table>
    ${drill.calib.length ? `<p class="dk-why">確信の度合い: ${esc(drillCalibStats())}</p>` : ""}</details></section>`;
}

// ---------------------------------------------------------------- 説明の練習 (ChatGPT の音声会話で説明し、記録を Claude が評価する)
// 1. 題材の「説明の練習」を押す → 指示文をコピーし、chatgpt.com/?q= で ChatGPT を開く (URL に入れるのは題材の要点と進め方だけ)
// 2. 音声で説明し、質問に答える → 最後に「記録」と送ると、ChatGPT が決まった形の記録を出す
// 3. その記録を共有かコピーで Brain に渡す → 依頼 explain → Claude が brain/practice/ に評価を書く
const EX_MARK = /【説明の練習の記録】/;
let explainOpen = null; // 始めたが、記録をまだ送っていない練習 [{ id, kind, ref, title, points, started }]
let practiceIndex = null;
let practicePending = [];

const exNoteText = {}; // 開いたノートの本文 (path → 本文)
/** ノートの本文から、要点として渡す部分を取り出す (前書き・関連の節・リンク記法を除く) */
function notePoints(text) {
  const body = String(text || "")
    .replace(/^---[\s\S]*?\n---\n/, "")
    .split(/\n##\s*(関連|参考|出典)/)[0]
    .replace(/!\[\[[^\]]*\]\]/g, "")
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return body.split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").trim()).filter((l) => l.length > 6).slice(0, 12);
}
async function noteMaterial(path, title) {
  let text = exNoteText[path];
  if (text == null) {
    const f = await GH.getFile(path);
    text = f ? f.text : "";
    exNoteText[path] = text;
  }
  return { kind: "note", ref: path, title: title || path.split("/").pop().replace(/\.md$/, ""), source: "引き出しのノート", points: notePoints(text) };
}
async function exMaterial(k, id) {
  if (k === "note") return noteMaterial(id);
  if (k === "audio") {
    const a = (playlist || []).find((x) => x.id === id);
    if (!a) return null;
    const m = a.note ? await noteMaterial(a.note, a.title.replace(/^音声解説[:：]\s*/, "")) : { kind: "audio", ref: id, title: a.title, source: "", points: [] };
    return { ...m, source: "聴いた音声" };
  }
  if (k === "research") {
    const d = rvDoc && rvDoc.id === id ? rvDoc : null;
    if (!d) return null;
    const r = d.result || {};
    const q = (d.payload && d.payload.question) || "";
    return { kind: k, ref: id, title: r.title || d.title || "", source: "調べた結果", points: [q && "問い: " + q, r.answer].filter(Boolean) };
  }
  if (k === "signal") {
    const it = sigById(id);
    if (!it) return null;
    return {
      kind: k, ref: id, title: it.title || "", source: SIG_LABEL,
      points: [it.intended_use && "本来の使い方: " + it.intended_use, it.observed_use && "実際の使われ方: " + it.observed_use, it.why && "そう使う理由 (仮説): " + it.why].filter(Boolean),
      hint: "なぜ人がこの使い方を始めたのかを、私の仮説として説明します。",
    };
  }
  if (k === "owned") {
    const o = (bookOwned || []).find((x) => x.title === id);
    if (!o) return null;
    return { kind: k, ref: id, title: "『" + o.title + "』", source: o.author || "", points: [], book: true };
  }
  if (k === "news") {
    const it = newsItem(id);
    if (!it) return null;
    return { kind: k, ref: id, title: it.headline || it.title || "", source: it.source || "", points: [].concat(it.message || [], it.summary || [], it.so_what || [], it.why || [], it.implication || []).filter(Boolean) };
  }
  if (k === "book") {
    const b = bookById(id);
    if (!b) return null;
    return { kind: k, ref: id, title: "『" + (b.ja_title || b.title) + "』", source: b.author || "", points: [b.why].filter(Boolean), book: true };
  }
  if (k === "frame") {
    const c = findCard(id);
    if (!c) return null;
    return { kind: k, ref: id, title: c.word, source: "思考のフレーム", points: [c.summary].filter(Boolean) };
  }
  return null;
}

/** ChatGPT に送る指示文。URL に入れるので短く保ち、個人のメモは入れない */
function explainPrompt(m, id) {
  let pts = m.points.map((x) => "- " + String(x).trim()).join("\n");
  if (pts.length > 600) pts = pts.slice(0, 600) + "…"; // URL が長すぎると開けないことがあるので、要点は短く切る
  return `あなたは、私の「説明の練習」の聞き手です。このあと音声で会話します。

題材: ${m.title}${m.source ? "(" + m.source + ")" : ""}
練習ID: ${id}
題材の要点 (私の説明とのずれを確かめるためのものです。私には先に言わないでください):
${pts || "- (要点なし)"}${m.book ? "\n- この本について、あなたが知っている内容も使ってください" : ""}${m.hint ? "\n- " + m.hint : ""}

進め方:
1. 最初は「どうぞ、説明してください」とだけ言ってください。私は題材を見ずに、初めて聞く後輩に説明するつもりで話します。
2. 説明を聞いたら、私の主張を1文にまとめて返してください。
3. 初めて聞く人が分からない点を、質問として1つずつ聞いてください。私が答えてから次の質問に進みます。質問は3つまでです。
4. 要点とずれていたり抜けていたりしたら、正しい答えは言わずに、どこがずれているかだけ伝えてください。
5. 私の代わりに説明し直したり、模範の説明を言ったりしないでください。
6. 質問が終わったら、もう一度最初から1分で説明するよう頼んでください。
7. 私が文字で「記録」と送ったら、次の形で記録を出してください。私の発言は要約せず、話したとおりに書いてください。

【説明の練習の記録】
練習ID: ${id}
題材: ${m.title}
最初の説明:
質問と私の答え:
最後の説明:
あなたから見て、私がまだ分かっていない点:

それでは始めます。最初の一言だけ返してください。`;
}

async function exStart(k, id) {
  let m = null;
  try { m = await exMaterial(k, id); } catch {}
  if (!m) return toast("題材を読み込めませんでした。");
  const pid = "x" + stamp();
  const text = explainPrompt(m, pid);
  if (!explainOpen) explainOpen = (await DB.get("explainOpen")) || [];
  explainOpen.unshift({ id: pid, kind: m.kind, ref: m.ref, title: m.title, points: m.points, started: today() });
  explainOpen = explainOpen.slice(0, 20);
  await DB.set("explainOpen", explainOpen);
  await drillLoad();
  const doneBefore = pDone(today());
  drill.exDays[today()] = (drill.exDays[today()] || 0) + 1;
  practiceCheck(doneBefore);
  renderPractice();
  // 先にコピーする (ChatGPT が開くと、この画面からはコピーできなくなる)。URL で文が入らなかったときは貼り付けて送る
  let copied = true;
  try { await navigator.clipboard.writeText(text); } catch { copied = false; }
  window.open("https://chatgpt.com/?q=" + encodeURIComponent(text), "_blank", "noopener");
  toast(
    (copied ? "指示文をコピーして、ChatGPT を開きました。文が入っていなければ、貼り付けて送ってください。" : "ChatGPT を開きました。") +
      "送ったあと、音声会話のボタンを押して説明を始めてください。",
    7000
  );
}

async function renderExplain() {
  const root = $("#ex-list");
  if (!root) return;
  if (!explainOpen) explainOpen = (await DB.get("explainOpen")) || [];
  if (!practiceIndex) practiceIndex = (await DB.get("practiceIndex")) || null;
  drawExplain();
  await exBuildPool();
  drawExplain();
  try {
    const [{ data }, pend] = await Promise.all([GH.getJSON(P.practiceIndex, []), readTasks(P.pending, "explain", 6).catch(() => [])]);
    practiceIndex = Array.isArray(data) ? data : [];
    await DB.set("practiceIndex", practiceIndex);
    practicePending = pend.map(({ f, d }) => ({ f, title: (d && d.title) || f.name }));
  } catch {
    if (!practiceIndex) practiceIndex = [];
  }
  if (view === "think") drawExplain();
}

// ---- 言語化の練習 (今日の1問): 手元にある題材から日替わりで1つ出す。「別の題材」で次に進む。「思考のフレームから選ぶ」で引き出しのフレームを自分で選ぶ
let exTodayShift = 0;
let exPicked = null; // 自分で選んだフレーム { k, id, title, label }
let exPool = [];
async function exBuildPool() {
  const pool = [];
  try {
    if (!newsData) newsData = (await GH.getJSON(P.newsLatest, null)).data;
  } catch {}
  try {
    if (!signalsData) signalsData = (await GH.getJSON(P.signalsLatest, null)).data;
  } catch {}
  if (!bookshelf) bookshelf = await DB.get("bookshelf");
  if (!bookStatus) bookStatus = (await DB.get("bookStatus")) || {};
  if (!bookOwned) bookOwned = await DB.get("bookOwned");
  if (!drawerData) drawerData = await DB.get("drawerData");
  for (const it of (newsData && newsData.items) || []) pool.push({ k: "news", id: it.id, title: it.headline || it.title, label: "ニュース" });
  for (const it of (signalsData && signalsData.items) || []) pool.push({ k: "signal", id: it.id, title: it.title, label: SIG_LABEL });
  for (const b of ((bookshelf && bookshelf.books) || []).filter(isRead)) pool.push({ k: "book", id: b.id, title: "『" + (b.ja_title || b.title) + "』", label: "読んだ本" });
  for (const o of bookOwned || []) pool.push({ k: "owned", id: o.title, title: "『" + o.title + "』", label: "手元にある本" });
  for (const d of drawerData || []) for (const b of d.boxes) for (const c of b.cards) pool.push({ k: "frame", id: c.word, title: c.word, label: "引き出しのカード" });
  for (const a of playlist || []) pool.push({ k: "audio", id: a.id, title: a.title.replace(/^音声解説[:：]\s*/, ""), label: "聴いた音声" });
  // 種類ごとに分け、日ごとに種類を回す (本が数百冊あっても本ばかりにならないように)
  const done = new Set((practiceIndex || []).map((r) => r.title));
  const byKind = {};
  for (const x of pool) if (x.title && !done.has(x.title)) (byKind[x.label] = byKind[x.label] || []).push(x);
  exPool = Object.values(byKind);
}
function exToday() {
  if (exPicked) return exPicked;
  if (!exPool.length) return null;
  const day = Math.floor((Date.now() + 9 * 3600e3) / 86400e3) + exTodayShift;
  const group = exPool[day % exPool.length];
  return group[(day * 7919) % group.length];
}

function drawExplain() {
  const t = exToday();
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか固定文字
  $("#ex-today").innerHTML = t
    ? `<section class="ex-today">${helpHead("言語化の練習", `「練習を始める」を押すと ChatGPT が開きます。音声会話で、題材を見ずに説明します。終わったら ChatGPT に「記録」と送り、出てきた記録を Brain に貼ります。Claude が評価して、点数と次に練習することを残します。題材は「${t === exPicked ? "思考のフレーム" : t.label}」から選んでいます。`)}
      <p class="ex-today-t">${esc(t.title)}</p>
      <p class="ex-today-q">この題材を見ずに、1分で説明してください。</p>
      <button class="primary ex-go" data-action="ex-start" data-k="${esc(t.k)}" data-id="${esc(t.id)}">練習を始める</button>
      <div class="ex-alt"><button class="text-btn" data-action="ex-next">別の題材にする</button>
      <button class="text-btn" data-action="ex-pick-open">思考のフレームから選ぶ</button></div></section>`
    : "";
  const openList = explainOpen || [];
  const open = openList.length
    ? `<h3 class="ex-h">記録を待っている練習 (${openList.length}件)</h3>
      <p class="ex-h-note">ChatGPT に「記録」と送り、出てきた記録を貼ってください。</p>
      <div class="ex-rows">${openList
        .map((x) => `<div class="ex-row">
          <div class="ex-row-main"><span class="ex-row-t">${esc(x.title)}</span><span class="ex-row-d">${esc(x.started || "")} に開始</span></div>
          <button class="ex-row-go" data-action="ex-paste" data-id="${esc(x.id)}">記録を貼る</button>
          <details class="ex-menu"><summary aria-label="その他の操作">⋯</summary><button data-action="ex-drop" data-id="${esc(x.id)}">この練習をやめる</button></details>
        </div>`)
        .join("")}</div>`
    : "";
  const pend = practicePending
    .map((x) => {
      const i = taskInfo(x.f.name);
      return `<div class="kn-note"><span class="spinner"></span>${esc(x.title)}<small>${i.mins != null ? `評価を依頼してから${i.mins}分経過 (目安は${i.eta}分)` : ""}</small></div>`;
    })
    .join("");
  const doneList = practiceIndex || [];
  const done = doneList.length
    ? `<h3 class="ex-h">評価の結果</h3><div class="ex-rows">${doneList
        .map((r) => `<button class="ex-row ex-done" data-action="ex-open" data-path="${esc(r.path)}">
          <div class="ex-row-main"><span class="ex-row-t">${esc(r.title || "")}</span><span class="ex-row-d">${esc(r.date || "")}</span></div>
          <span class="ex-score">${esc(String(r.score_first ?? "?"))} → ${esc(String(r.score_last ?? "?"))}点</span></button>`)
        .join("")}</div>`
    : "";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか固定文字
  $("#ex-list").innerHTML = open + (pend ? `<h3 class="ex-h">評価を待っている練習</h3>${pend}` : "") + done;
}

/** 引き出しのフレームを、引き出し→箱の順に名前だけ並べる。押すと言語化の練習の題材になる */
async function exPickOpen() {
  if (!drawerData) drawerData = await DB.get("drawerData");
  if (!drawerData) {
    try { drawerData = await loadDrawerData(); } catch {}
  }
  if (!drawerData || !drawerData.length) return toast("フレームを読み込めませんでした。引き出しを一度開いてから、もう一度押してください。");
  $("#modal-title").textContent = "思考のフレームから選ぶ";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか固定文字
  $("#modal-body").innerHTML = drawerData
    .map((d) => `<section class="fp-d" style="--c:${esc(d.color)}"><h3 class="fp-dn">${esc(d.name)}</h3>${d.boxes
      .map((b) => `<div class="fp-b"><div class="fp-bn">${esc(b.name)}</div><div class="fp-ws">${b.cards
        .map((c) => `<button class="fp-w" data-action="ex-pick" data-id="${esc(c.word)}">${esc(c.word)}</button>`)
        .join("")}</div></div>`)
      .join("")}</section>`)
    .join("");
  $("#modal").hidden = false;
  $("#modal-body").scrollTop = 0;
}
function exPick(word) {
  exPicked = { k: "frame", id: word, title: word, label: "思考のフレーム" };
  $("#modal").hidden = true;
  drawExplain();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function exPasteModal(id, text) {
  if (!id && text) {
    const m = text.match(/練習ID[:：]\s*(x\d[\w-]*)/);
    if (m) id = m[1];
  }
  const x = (explainOpen || []).find((y) => y.id === id);
  $("#modal-title").textContent = "練習の記録を貼る";
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
  $("#modal-body").innerHTML = `${x ? `<p class="hint">題材: ${esc(x.title)}</p>` : ""}
    <textarea id="ex-record" rows="12" placeholder="ChatGPT が出した【説明の練習の記録】をここに貼ってください">${esc(text || "")}</textarea>
    <div class="btn-row"><button class="ghost" data-action="ex-clip">コピーした記録を貼る</button>
      <button class="primary" data-action="ex-send" data-id="${esc(id || "")}">評価を依頼する</button></div>
`;
  $("#modal").hidden = false;
}

async function exSend(id) {
  const record = ($("#ex-record").value || "").trim();
  if (record.length < 40) return toast("記録が短すぎます。ChatGPT が出した記録をそのまま貼ってください。");
  if (!id) {
    const m = record.match(/練習ID[:：]\s*(x\d[\w-]*)/);
    if (m) id = m[1];
  }
  const x = (explainOpen || []).find((y) => y.id === id);
  const t = record.match(/題材[:：]\s*(.+)/);
  const title = (x && x.title) || (t ? t[1].trim() : "題材不明");
  const task = await createTask(
    "explain",
    ("説明の練習: " + title).slice(0, 60),
    { practice_id: id || null, kind: x ? x.kind : null, ref: x ? x.ref : null, title, points: x ? x.points : [], record },
    { stay: true }
  );
  if (!task) return;
  explainOpen = (explainOpen || []).filter((y) => y.id !== id);
  await DB.set("explainOpen", explainOpen);
  closeModal();
  toast("評価を依頼しました。数分から20分ほどで、考えるタブに結果が出ます。", 5000);
  renderExplain();
}

async function exOpen(path) {
  $("#modal-title").textContent = "説明の練習";
  $("#modal-body").innerHTML = '<div class="kn-empty"><span class="spinner"></span>読み込み中…</div>';
  $("#modal").hidden = false;
  let r;
  try { r = (await GH.getJSON(path, null)).data; } catch {}
  if (!r) {
    $("#modal-body").textContent = "評価を読み込めませんでした。電波がない可能性があります。";
    return;
  }
  // 抜けごとに「こう言えばよかった」の1文を添える (gap_fixes。2026-12-20 より前の評価には無い)
  const fixes = (a) => (Array.isArray(a) ? a : []);
  const gapsHtml = (gaps, gf) =>
    "<ul>" + gaps.map((y, i) => "<li>" + esc(y) + (fixes(gf)[i] ? '<span class="ex-fix"><b>こう言えばよかった</b>' + esc(fixes(gf)[i]) + "</span>" : "") + "</li>").join("") + "</ul>";
  const qa = (r.qa || []).map((y) => `<div class="ex-qa"><b>問い: ${esc(y.q || "")}</b><div>${esc(y.a || "")}</div></div>`).join("");
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済み
  $("#modal-body").innerHTML = `<h3 class="ex-title">${esc(r.title || "")}</h3>
    <div class="meta">${esc(r.date || "")}</div>
    <div class="kn-block"><b>伝わりやすさ (5点満点)</b>最初の説明 ${esc(String(r.score_first ?? "?"))}点 → 最後の説明 ${esc(String(r.score_last ?? "?"))}点<br>${esc(r.score_reason || "")}</div>
    ${r.claim ? `<div class="kn-block"><b>あなたの主張を1文にすると</b>${esc(r.claim)}</div>` : ""}
    ${(r.gaps || []).length ? `<div class="kn-block"><b>まだ説明できていない点</b>${gapsHtml(r.gaps, r.gap_fixes)}</div>` : ""}
    ${r.model ? `<div class="kn-block kn-tr"><b>模範の説明</b>${esc(r.model)}</div>` : ""}
    ${r.next ? `<div class="kn-block"><b>次に練習すること</b>${esc(r.next)}</div>` : ""}
    <details class="ex-raw"><summary>説明と質問のやり取り</summary>
      <div class="kn-block"><b>最初の説明</b>${esc(r.first || "")}</div>
      ${qa}
      <div class="kn-block"><b>最後の説明</b>${esc(r.last || "")}</div>
    </details>`;
}

// ---------------------------------------------------------------- 引き出し (フレームを引き出し→箱→カードで見る)
// データは _AI_DIGEST.md(大分類=引き出し、中分類=箱、メインのフレーム=カード)。パスはリポジトリの一覧で引く。
// 図は vault/メモ/00_assets/concept/<名前>.svg(無ければ仮の記号)。開くたびに GitHub の最新を読み直す。
/** 一覧の前板に添える英語の副題。無い引き出しは副題を出さない */
const DRAWER_EN = { "問題解決": "Problem Solving", "意思決定": "Decision Making", "認知・意思決定": "Cognition &amp; Decision", "競争戦略": "Competitive Strategy", "組織": "Organization", "リーダーシップ": "Leadership", "コミュニケーション": "Communication" };
/** 引き出しの前板の中身: 真鍮の名札枠 (分野名と英語の副題) */
function plateInner(x) {
  const en = DRAWER_EN[x.name];
  const n = x.name.length >= 9 ? " longer" : x.name.length >= 7 ? " long" : "";
  return `<span class="dr-can"><i class="dr-screw"></i><i class="dr-screw"></i><i class="dr-screw"></i><i class="dr-screw"></i><span class="dr-face"><span class="dr-panel">
      <span class="dr-band"><span class="dr-name${n}">${esc(x.name)}</span></span>
      ${en ? `<span class="dr-en">${en}</span>` : ""}
    </span></span></span>`;
}

/** 引き出しを手前に引き、中を画面いっぱいに広げる。広げた幕を返し、次の画面を描いたあとに消す */
async function pullDrawer(btn) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  $("#drawer-root").classList.add("pulling");
  btn.classList.add("pulled");
  await wait(450);
  const r = btn.getBoundingClientRect();
  const z = document.createElement("div");
  z.className = "dr-zoom go";
  z.style.cssText = `--x:${r.left}px;--y:${r.top}px;--w:${r.width}px;--h:${r.height}px`;
  document.body.append(z);
  await wait(450);
  return z;
}
function endPull(z) {
  $("#drawer-root").classList.remove("pulling");
  if (!z) return;
  z.classList.add("out");
  setTimeout(() => z.remove(), 400);
}

// 「認知・意思決定」は 2026-12-19 に「意思決定」へ改めた。Thinking の索引が新しい名前になるまでの間も出せるよう、古い名前も残す
const DRAWER_COLORS = { "問題解決": "#c8892f", "意思決定": "#3f8f8a", "認知・意思決定": "#3f8f8a", "競争戦略": "#b5523b", "組織": "#6f8f3e", "リーダーシップ": "#7a5c9e", "コミュニケーション": "#3d6fa3" };
let drawerData = null;
const drawerAt = { d: null, b: null, c: null };
// 引き出しの中 (カードの一覧)で最後に見ていた位置。引き出しの名前ごとに覚え、カードやノートから戻ったときにその位置で開く
const drawerScroll = {};
let drawerShownTray = null; // いま画面に出しているカードの一覧の引き出しの名前。一覧でないときは null
$("#drawer-root").addEventListener("scroll", (e) => {
  if (drawerShownTray) drawerScroll[drawerShownTray] = e.currentTarget.scrollTop;
}, { passive: true });

/** 語の途中で改行しないよう、文字の種類 (カタカナ・漢字・英数)の続きを折り返さない塊 (span.ph)にする。ひらがなや記号は前の塊につなげる */
function phrase(text) {
  const kind = (ch) => (/\s/.test(ch) ? "sp" : /[゠-ヿ]/.test(ch) ? "kana" : /[一-鿿々]/.test(ch) ? "kanji" : /[0-9]/.test(ch) ? "num" : /[A-Za-z]/.test(ch) ? "latin" : "glue");
  const chunks = [];
  let lastKind = "sp";
  for (const ch of String(text || "")) {
    const k = kind(ch);
    // 数字で始まる塊は「8の字運動」「3形式」のように後ろの数文字とまとめる
    if (k === "sp") chunks.push(" ");
    else if (lastKind !== "sp" && (k === "glue" || k === lastKind || (/^[0-9]/.test(chunks[chunks.length - 1]) && chunks[chunks.length - 1].length < 6))) chunks[chunks.length - 1] += ch;
    else chunks.push(ch);
    lastKind = k;
  }
  // 長いカタカナ語は、よく付く語尾の前でだけ折り返せるようにする (アイゼンハワー|マトリクス)
  const tail = /^(.{2,}?)(マトリクス|ツリー|プランニング|カーブ|モデル|プロセス|オプション|ライフサイクル|ポジショニング|マネジメント|パレット|コスト|マップ)$/;
  return chunks
    .flatMap((c) => (c.length > 7 && tail.test(c) ? c.match(tail).slice(1) : [c]))
    .map((c) => (c === " " ? " " : `<span class="ph">${esc(c)}</span>`))
    .join("");
}
/** 塊が枠からはみ出す見出しは、収まるまで字を小さくする */
function fitText(root) {
  for (const el of root.querySelectorAll(".dr-fit")) {
    let size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && size > 10) el.style.fontSize = (size -= 1) + "px";
  }
}
/** 開いているカードから、前 (step = -1) か次 (step = 1) のカードに移る。引き出しの中の箱をまたいで、一覧の順に進む。端では知らせて止まる */
function drawerStep(step) {
  const D = drawerData && drawerData.find((x) => x.name === drawerAt.d);
  if (!D || drawerAt.c === null) return;
  const order = D.boxes.flatMap((x) => x.cards.map((_, i) => ({ b: x.name, c: i })));
  const i = order.findIndex((x) => x.b === drawerAt.b && x.c === drawerAt.c);
  const next = i < 0 ? null : order[i + step];
  if (!next) return toast(step > 0 ? "これが最後のカードです。" : "これが最初のカードです。", 1800);
  drawerGo(next);
  window.scrollTo(0, 0);
  const sec = $("#view-drawer");
  sec.classList.remove("swipe-l", "swipe-r");
  void sec.offsetWidth; // アニメーションをやり直す
  sec.classList.add(step > 0 ? "swipe-l" : "swipe-r");
}

/** 引き出しの中を移る。端末の「戻る」で1つ前に戻れるよう履歴に積む */
function drawerGo(next) {
  Object.assign(drawerAt, next);
  navPush();
  renderDrawer();
}

// ---------------------------------------------------------------- 端末の「戻る」
// 画面 (タブ・知る/調べるの面・本棚の棚・引き出しの位置・練習の問題と解説)が変わるたびに履歴に積み、
// 「戻る」でその1つ前の画面に戻す。開いている記事やノート (モーダル)は「戻る」で閉じる。
let navRestoring = false;
function screenState() {
  return {
    v: view,
    ks: view === "news" ? knowSub : null,
    bk: view === "news" && knowSub === "books" ? bookAt.domain : null,
    ex: view === "explore" ? exploreSub : null,
    dr: view === "drawer" ? { ...drawerAt } : null,
    dk: view === "drill" ? drillKey() : null,
  };
}
const screenKey = (st) => JSON.stringify([st.v, st.ks, st.bk, st.ex, st.dr, st.dk]);
function navPush() {
  if (navRestoring) return;
  const st = screenState();
  if (!history.state || !history.state.v) return history.replaceState(st, ""); // 起動直後の1枚目
  if (screenKey(history.state) === screenKey(st)) return;
  history.pushState(st, "");
}
/** モーダルを開いたら履歴に1つ積む (「戻る」で閉じられるように) */
new MutationObserver(() => {
  if (!$("#modal").hidden && !(history.state && history.state.modal)) history.pushState({ ...screenState(), modal: true }, "");
}).observe($("#modal"), { attributes: true, attributeFilter: ["hidden"] });
/** ×や外側で閉じた時は、積んだ分を戻す */
// ノート用の紙の見た目 (paper) は、ポップアップが閉じたら外す
new MutationObserver(() => {
  if (!$("#modal").hidden) return;
  $("#modal").classList.remove("paper");
  noteBack.length = 0; // 閉じたら、戻る先の記録も捨てる
  curNote = null;
}).observe(document.getElementById("modal"), { attributes: true, attributeFilter: ["hidden"] });
// ポップアップの中身を入れ替えたら、いちばん上から見せる。ノートの中のリンクで別のノートを開いたとき、前のノートで下までスクロールした位置が残らないように。
// 図の読み込みやリンクの見た目の変更は中の要素の差し替えなので、ここでは数えない (subtree を見ない)
// 位置はすぐと、次に画面を描く時の 2 回戻す。スマホの Safari などは、隠れている間や指で弾いた慣性で動いている間に戻しても効かないことがあるため
function modalToTop() {
  $("#modal-body").scrollTop = 0;
  requestAnimationFrame(() => { $("#modal-body").scrollTop = 0; });
}
new MutationObserver(modalToTop).observe(document.getElementById("modal-body"), { childList: true });
// 隠れていたポップアップを出したときも、いちばん上から見せる
new MutationObserver(() => { if (!$("#modal").hidden) modalToTop(); }).observe(document.getElementById("modal"), { attributes: true, attributeFilter: ["hidden"] });
function closeModal() {
  // リンクでたどったノートの分も履歴に積んであるので、その分もまとめて戻す
  const n = noteBack.length;
  noteBack.length = 0;
  if (!$("#modal").hidden && history.state && history.state.modal) history.go(-(n + 1));
  else $("#modal").hidden = true;
}
window.addEventListener("popstate", (e) => {
  // リンクでたどったノートを見ているときの「戻る」は、ポップアップを閉じずに前のノートを開く
  if (noteBack.length && !$("#modal").hidden) return void noteGoBack();
  const st = e.state;
  const wasModal = !$("#modal").hidden || !$("#rv").hidden;
  if (!$("#modal").hidden) $("#modal").hidden = true;
  if (!$("#rv").hidden) closeViewer();
  if (!st || !st.v) return;
  const dk = st.v === "drill" ? drillFind(st.dk) : -1;
  if (st.v === "drill" && dk < 0) { history.back(); return; } // 終わった回の練習の画面は飛ばす
  const same = screenKey(st) === screenKey(screenState());
  if (same && !wasModal) { history.back(); return; } // 見た目の変わらない履歴は飛ばす
  if (same) return;
  navRestoring = true;
  try {
    if (st.ks) setKnowSub(st.ks);
    if (st.ex) exploreSub = st.ex;
    bookAt.domain = st.bk || null;
    Object.assign(drawerAt, st.dr || { d: null, b: null, c: null });
    if (dk >= 0) drillRun.pos = dk;
    if (st.v !== view) switchView(st.v);
    else if (view === "news") { if (knowSub === "books") drawBooks(); else renderKnow(); }
    else if (view === "explore") renderExploreAll();
    else if (view === "drawer") renderDrawer();
    else if (view === "drill") drillDraw();
    window.scrollTo(0, 0);
  } finally {
    navRestoring = false;
  }
});
const slideCache = {};
const figCache = {};

/** _AI_DIGEST.md を [{name, desc, color, boxes:[{name, cards:[{word, tag, summary}]}]}] にする */
function parseDigest(md) {
  const out = [];
  let d = null, b = null;
  for (const line of md.split(/\r?\n/)) {
    const h2 = line.match(/^## (.+?) — (.+)$/);
    if (h2) { d = DRAWER_COLORS[h2[1]] ? { name: h2[1], desc: h2[2], color: DRAWER_COLORS[h2[1]], boxes: [] } : null; if (d) out.push(d); b = null; continue; }
    if (!d) continue;
    const h3 = line.match(/^### (.+)$/);
    if (h3) { b = /^参考/.test(h3[1]) ? null : { name: h3[1], cards: [] }; if (b) d.boxes.push(b); continue; }
    const it = b && line.match(/^- (?:\*\*(.+?)\*\* )?\[\[([^\]|]+)\]\]\s*\|\s*(.+)$/);
    if (it) b.cards.push({ tag: it[1] || "", word: it[2], summary: it[3] });
  }
  return out.filter((x) => x.boxes.length);
}

/** ファイル名「A 顧客：セグメンテーション.md」→ 名前「セグメンテーション」 */
const frameKey = (file) => file.replace(/\.(md|svg)$/, "").replace(/^[A-Z] /, "").split("：").pop();

async function loadDrawerData() {
  const [f, tree, pl] = await Promise.all([
    GH.getFile(`${P.vault}/00_索引/_AI_DIGEST.md`),
    GH.getTree(),
    GH.getJSON(P.playlist, []).catch(() => null),
  ]);
  if (pl && Array.isArray(pl.data)) { playlist = pl.data; await DB.set("playlist", playlist); }
  const paths = {}, figs = {};
  for (const t of tree) {
    if (t.type !== "blob") continue;
    if (/^vault\/メモ\/[1-6]0_[^/]+\/[1-8]_[^/]+\/[^/]+\.md$/.test(t.path)) paths[frameKey(t.path.split("/").pop())] = t.path;
    else if (t.path.startsWith(`${P.vault}/00_assets/concept/`) && t.path.endsWith(".svg")) figs[frameKey(t.path.split("/").pop())] = { path: t.path, sha: t.sha };
  }
  const data = parseDigest(f ? f.text : "");
  for (const d of data) for (const b of d.boxes) for (const c of b.cards) {
    c.path = paths[c.word] || "";
    c.fig = figs[c.word] || null;
    const a = playlist.find((x) => x.frame === c.word); // 新しい順に並んでいるので最初が最新
    c.audio = a ? { file: a.file, title: a.title, min: a.est_minutes } : null;
  }
  await DB.set("drawerData", data);
  // 出来上がった音声解説は「作成中」から外す。3時間たっても出来ない依頼は、もう一度頼めるよう外す
  if (frameAudioReq) {
    const done = new Set(data.flatMap((d) => d.boxes.flatMap((b) => b.cards.filter((c) => c.audio).map((c) => c.word))));
    for (const [w, t] of Object.entries(frameAudioReq)) if (done.has(w) || Date.now() - new Date(t).getTime() > 3 * 3600e3) delete frameAudioReq[w];
    await DB.set("frameAudioReq", frameAudioReq);
  }
  return data;
}

/** 図の仮置き (concept/<名前>.svg が無いとき)。名前から2軸・流れ・曲線・輪のどれかを当てる */
function frameGlyph(word) {
  const k = /マトリクス|4問|4タイプ|4類型|ポジショニング|セグメンテーション|分析|パレット|×/.test(word) ? "m"
    : /プロセス|ステップ|5問|順位|ピラミッド|運動|パターン|OARR|ツリー|階層/.test(word) ? "f"
    : /曲線|カーブ|サイクル|理論|仮説|外部性/.test(word) ? "c" : "o";
  const body = {
    m: '<rect class="ink" x="40" y="10" width="240" height="180" rx="6"/><path class="ink" d="M160 10v180M40 100h240"/><circle class="accf" cx="220" cy="55" r="14"/>',
    f: '<circle class="ink" cx="60" cy="100" r="22"/><circle class="ink" cx="160" cy="100" r="22"/><circle class="accf" cx="260" cy="100" r="22"/><path class="ink" d="M82 100h56M182 100h56"/>',
    c: '<path class="acc" d="M50 170C110 165 140 40 280 30"/><path class="ink" d="M40 180h250M40 20v160"/>',
    o: '<circle class="ink" cx="160" cy="100" r="80"/><circle class="ink" cx="160" cy="100" r="40"/><circle class="accf" cx="160" cy="20" r="12"/>',
  }[k];
  return `<svg class="dr-fig" viewBox="0 0 320 200" aria-hidden="true">${body}</svg>`;
}

/** vault の SVG を安全な要素だけに絞って取り込む (スクリプト・外部参照・style・イベント属性を捨てる) */
const SVG_OK = new Set(["svg", "g", "path", "line", "polyline", "polygon", "rect", "circle", "ellipse", "text", "tspan", "marker", "defs", "title"]);
function cleanSvg(text) {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.nodeName !== "svg" || doc.querySelector("parsererror")) return null;
  const walk = (el) => {
    for (const ch of [...el.children]) {
      if (!SVG_OK.has(ch.nodeName)) { ch.remove(); continue; }
      walk(ch);
    }
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on") || n === "style" || n.includes("href") || (/url\(/i.test(a.value) && !/^url\(#[\w-]+\)$/.test(a.value.trim()))) el.removeAttribute(a.name);
    }
  };
  walk(root);
  root.removeAttribute("width");
  root.removeAttribute("height");
  root.setAttribute("class", "dr-fig");
  root.setAttribute("aria-hidden", "true");
  return root;
}

/** 画面にある図の置き場 (data-fig)へ、concept の SVG を差し込む。sha で端末に覚えておく */
async function fillFigures(root) {
  for (const slot of root.querySelectorAll("[data-fig]")) {
    const path = slot.dataset.fig, sha = slot.dataset.sha;
    try {
      let text = figCache[sha] || (await DB.get("fig:" + sha));
      if (!text) {
        const f = await GH.getFile(path);
        text = f ? f.text : "";
        if (text) await DB.set("fig:" + sha, text);
      }
      figCache[sha] = text;
      const svg = text && cleanSvg(text);
      if (svg && slot.isConnected) slot.replaceChildren(document.importNode(svg, true));
    } catch {}
  }
}

const figSlot = (c) => (c.fig ? `<span class="dr-figbox" data-fig="${esc(c.fig.path)}" data-sha="${esc(c.fig.sha)}">${frameGlyph(c.word)}</span>` : `<span class="dr-figbox">${frameGlyph(c.word)}</span>`);

/** 音声解説ボタン: 出来ていれば再生、依頼済みなら作成中、まだなら作る */
let frameAudioReq = null; // { フレーム名: 依頼した時刻 }
function listenButton(c) {
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>';
  if (c.audio) return `<button class="dr-listen" data-action="dr-listen" data-word="${esc(c.word)}">${icon}音声解説を聞く${c.audio.min ? `(約${esc(c.audio.min)}分)` : ""}</button>`;
  if (!c.path) return "";
  if ((frameAudioReq || {})[c.word]) return `<button class="dr-listen wait" data-action="dr-listen-wait"><span class="spinner"></span>音声解説を作成中 (数分から20分ほど)</button>`;
  return `<button class="dr-listen" data-action="dr-listen-make" data-word="${esc(c.word)}">${icon}音声解説を依頼</button>`;
}
const findCard = (word) => {
  for (const d of drawerData || []) for (const b of d.boxes) for (const c of b.cards) if (c.word === word) return c;
  return null;
};
async function requestFrameAudio(word) {
  const c = findCard(word);
  if (!c || !c.path) return;
  const task = await createTask("learn", "音声解説: " + word.slice(0, 30), { frame: word, paths: [c.path], minutes: 5 }, { stay: true });
  if (!task) return;
  frameAudioReq[word] = task.created;
  await DB.set("frameAudioReq", frameAudioReq);
  toast("音声解説を依頼しました。完成すると、このカードから聞けます。", 5000);
  renderDrawer();
}
/** カードの中で再生する。端末に無ければ GitHub から取ってきて保存する */
async function playFrameAudio(word) {
  const c = findCard(word);
  if (!c || !c.audio) return;
  const slot = $("#dr-audio");
  try {
    let blob = await DB.audioGet(c.audio.file);
    if (!blob) {
      toast("音声を読み込んでいます…", 3000);
      blob = await GH.getBlob(`${P.audioDir}/${c.audio.file}`);
      await DB.audioSet(c.audio.file, blob);
    }
    if (!slot || !slot.isConnected) return;
    const au = document.createElement("audio");
    au.controls = true;
    au.className = "dr-player";
    au.src = URL.createObjectURL(blob);
    au.playbackRate = speed;
    au.onplay = () => (au.playbackRate = speed);
    slot.replaceChildren(au);
    au.play().catch(() => {});
    if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: c.audio.title, artist: "Brain", album: "音声解説" });
  } catch (e) {
    toast("音声を読み込めませんでした: " + e.message);
  }
}

async function renderDrawer(opts = {}) {
  if (!frameAudioReq) frameAudioReq = (await DB.get("frameAudioReq")) || {};
  const root = $("#drawer-root");
  if (!drawerData) drawerData = await DB.get("drawerData");
  if (!drawerData || opts.reload) {
    // 開くたびに最新を読む。手元にあれば先に出し、届いたら差し替える
    const p = loadDrawerData().then((data) => {
      const changed = JSON.stringify(data) !== JSON.stringify(drawerData);
      drawerData = data;
      if (changed && view === "drawer") renderDrawer();
    }).catch(() => { if (!drawerData) { drawerData = []; renderDrawer(); } });
    if (!drawerData) {
      root.innerHTML = `<div class="dr-room-in"><div class="dr-loading"><span class="spinner"></span>引き出しの中身を読み込んでいます…</div></div>`;
      return p;
    }
  }
  const { d, b, c } = drawerAt;
  const D = drawerData.find((x) => x.name === d);
  const B = D && b ? D.boxes.find((x) => x.name === b) : null;
  const C = B && c !== null ? B.cards[c] : null;
  let html;
  if (!drawerData.length) {
    html = `<div class="dr-loading">引き出しの中身を読み込めませんでした。電波がない可能性があります。</div>`;
  } else if (C) {
    html = `<button class="dr-back" data-action="dr-go">← ${esc(D.name)}の引き出しに戻る</button>
      <article class="dr-index dr-big" style="--c:${esc(D.color)}">
        <span class="dr-crumb">${esc(D.name)} ／ ${esc(B.name)}</span>
        ${C.tag ? `<span class="dr-tag">${esc(C.tag)}</span>` : ""}
        <h2 class="dr-word dr-fit">${phrase(C.word)}</h2>
        <div class="dr-visual" id="dr-visual">${figSlot(C)}</div>
        <p class="dr-summary">${esc(C.summary)}</p>
        <div class="dr-actions">
          ${listenButton(C)}
          <div id="dr-audio"></div>
          ${C.path ? `<button class="dr-read" data-action="open-note" data-path="${esc(C.path)}">本文を読む</button>` : ""}
          <button class="dr-read" data-action="ex-start" data-k="frame" data-id="${esc(C.word)}">説明の練習</button>
        </div>
      </article>`;
  } else if (D) {
    html = `<button class="dr-back" data-action="dr-go" data-to="home">← 引き出しの一覧に戻る</button>
      <div class="dr-tray" style="--c:${esc(D.color)}">
        <p class="dr-desc">${esc(D.desc)}</p>
        <div class="dr-inside">${D.boxes
          .map((x) => `<section class="dr-sec"><h3 class="dr-sec-h">${phrase(x.name)}<small>${x.cards.length}</small></h3>
            <div class="dr-cards">${x.cards
              .map((y, i) => `<button class="dr-index dr-card" data-action="dr-card" data-b="${esc(x.name)}" data-i="${i}" style="animation-delay:${(0.3 + i * 0.06).toFixed(2)}s">
                ${y.tag ? `<span class="dr-tag">${esc(y.tag)}</span>` : ""}${figSlot(y)}<span class="dr-cword dr-fit">${phrase(y.word)}</span></button>`)
              .join("")}</div></section>`)
          .join("")}</div>
      </div>`;
  } else {
    html = `<div class="dr-mast"><span class="dr-mast-en">Cabinet of Frameworks</span><h2 class="dr-hero">思考の引き出し</h2></div>
      <div class="dr-cabinet">
        <div class="dr-grid">${drawerData
          .map((x, i) => `<button class="dr-plate" data-action="dr-open" data-name="${esc(x.name)}" style="--c:${esc(x.color)};animation-delay:${(i * 0.06).toFixed(2)}s" aria-label="${esc(x.name)}の引き出しを開ける">
            ${plateInner(x)}</button>`)
          .join("")}</div>
      </div>
      <div class="dr-tools">
        <button class="dr-tool" data-action="goto" data-view="capture"><span>＋</span>追加する</button>
        <button class="dr-tool" data-action="goto" data-view="learn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>音声で聴く</button>
      </div>`;
  }
  root.classList.toggle("is-home", !D && drawerData.length > 0);
  // 描き直す間の scroll は位置の記録に数えない (中身が短くなって位置が詰められるため)
  drawerShownTray = null;
  // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字
  root.innerHTML = `<div class="dr-lamp" aria-hidden="true"></div><div class="dr-room-in">${html}</div>`;
  // カードの一覧は最後に見ていた位置で開く。それ以外 (一覧・カード)は上から見せる。
  // 位置はすぐと、次に画面を描く時の 2 回戻す (描き直した直後は位置が効かない端末があるため)
  const tray = D && !C ? D.name : null;
  const top = (tray && drawerScroll[tray]) || 0;
  root.scrollTop = top;
  requestAnimationFrame(() => {
    if (tray !== (drawerAt.c === null ? drawerAt.d : null)) return;
    root.scrollTop = top;
    drawerShownTray = tray;
  });
  fitText(root);
  fillFigures(root);
  if (C && C.path && !C.fig) showFrameSlide(C.path);
}

/** concept の図が無いノートで pptx_slide があれば、そのスライド画像を出す */
async function showFrameSlide(path) {
  try {
    let url = slideCache[path];
    if (url === undefined) {
      const f = await GH.getFile(path);
      const m = f && f.text.match(/^pptx_slide:\s*(\d+)/m);
      url = "";
      if (m) {
        const blob = await GH.getBlob(`${P.vault}/00_assets/pptx/slide_${m[1].padStart(3, "0")}.png`);
        url = URL.createObjectURL(blob);
      }
      slideCache[path] = url;
    }
    const box = $("#dr-visual");
    if (url && box) {
      const img = new Image();
      img.alt = "";
      img.className = "dr-slide";
      img.src = url;
      box.replaceChildren(img);
    }
  } catch {}
}

// ---------------------------------------------------------------- ノート表示
/** ノート (Markdown)を画面用の HTML にする。
 *  - 前書き (--- で囲んだ分類の情報)は出さない
 *  - 表は表として、![[画像]] は図として出す (画像は fillNoteImages があとで読み込む)
 *  - 「関連ノード」「関連」「イメージ化」の節は、本文の邪魔にならないよう畳んでおく */
const MD_FOLD = /^(関連ノード|関連|イメージ化.*)$/;
/** かっこを半角にし、前の語と詰まるときは半角スペースを空ける(書き方の決まり。古いノートの全角かっこも表示ではそろえる) */
function jaParen(t) {
  return String(t).replace(/（/g, "(").replace(/）/g, ")").replace(/([\u3040-\u30ff\u3400-\u9fff\uff10-\uff5aA-Za-z0-9ー々」』%*])\(/g, "$1 (");
}
function mdInline(line) {
  return esc(jaParen(line))
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
    .replace(/!\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, (_, a) => `<figure class="md-fig" data-img="${esc(a.trim())}"></figure>`)
    .replace(/\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_, a, __, b) => `<span class="wikilink" role="link" tabindex="0" data-action="open-wiki" data-name="${a.split("#")[0].trim()}">${b || a}</span>`)
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}
function mdToHtml(md) {
  md = String(md || "").replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = md.split("\n");
  let html = "", inCode = false, inFold = false;
  // 箇条書きは字下げの深さで入れ子にする。stack の各段は開いている <ul>/<ol> と、その字下げの幅
  const stack = [];
  const indentOf = (l) => l.match(/^[ \t]*/)[0].replace(/\t/g, "    ").length;
  const endList = () => { while (stack.length) html += `</li></${stack.pop().tag}>`; };
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) { endList(); inCode = !inCode; html += inCode ? "<pre><code>" : "</code></pre>"; continue; }
    if (inCode) { html += esc(line) + "\n"; continue; }
    // 表: | で始まる行が続くところ。2行目の |---| は見出しの区切り
    if (/^\s*\|/.test(line)) {
      endList();
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const head = cells(rows[0]);
      const body = rows.slice(/^[\s|:-]+$/.test(rows[1] || "") ? 2 : 1).map(cells);
      // 4 列以上の表はスマホの幅に収まらず横にずらすことになるので、1 行を 1 枚のカードにして縦に並べる。
      // カードの見出しは 1 列目、その下に「列名: 内容」を並べる。空の欄は出さない
      if (head.length >= 4) {
        html += `<div class="md-rows">${body
          .map((r) => `<div class="md-row"><div class="md-row-h">${mdInline(r[0] || "")}</div><dl>${head
            .slice(1)
            .map((h, j) => (r[j + 1] ? `<dt>${mdInline(h)}</dt><dd>${mdInline(r[j + 1])}</dd>` : ""))
            .join("")}</dl></div>`)
          .join("")}</div>`;
        continue;
      }
      html += `<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${mdInline(c)}</th>`).join("")}</tr></thead><tbody>${body
        .map((r) => `<tr>${r.map((c) => `<td>${mdInline(c)}</td>`).join("")}</tr>`)
        .join("")}</tbody></table></div>`;
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      endList();
      const lv = h[1].length;
      if (lv <= 2 && inFold) { html += "</details>"; inFold = false; }
      if (lv === 2 && MD_FOLD.test(h[2].trim())) {
        html += `<details class="md-fold"><summary>${mdInline(h[2])}</summary>`;
        inFold = true;
      } else html += `<h${lv}>${mdInline(h[2])}</h${lv}>`;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { endList(); html += "<hr>"; continue; }
    const ul = line.match(/^\s*[-*] (.*)$/), ol = line.match(/^\s*\d+[.)] (.*)$/);
    if (ul || ol) {
      const want = ul ? "ul" : "ol";
      const ind = indentOf(line);
      while (stack.length && stack[stack.length - 1].ind > ind) html += `</li></${stack.pop().tag}>`;
      const top = stack[stack.length - 1];
      if (top && top.ind === ind && top.tag !== want) { html += `</li></${stack.pop().tag}>`; }
      const cur = stack[stack.length - 1];
      if (cur && cur.ind >= ind) html += "</li><li>";
      else { html += `<${want}><li>`; stack.push({ tag: want, ind }); }
      html += mdInline((ul || ol)[1]);
      continue;
    }
    endList();
    const l = mdInline(line.trim());
    if (!l) continue;
    html += /^<figure[^>]*><\/figure>$/.test(l) ? l : `<p>${l}</p>`;
  }
  endList();
  if (inCode) html += "</code></pre>";
  if (inFold) html += "</details>";
  return html;
}

/** ![[画像]] の置き場に画像を読み込む。Obsidian と同じく、名前だけでリポジトリのどこにあっても探す */
let imgIndex = null; // 画像の名前 → リポジトリ内の場所
const imgCache = {}; // 場所 → 画面で使う URL
async function fillNoteImages(root) {
  const slots = [...root.querySelectorAll("figure[data-img]")];
  if (!slots.length) return;
  for (const f of slots) f.innerHTML = '<span class="md-fig-wait"><span class="spinner"></span>図を読み込んでいます</span>';
  try {
    if (!imgIndex) {
      // 読み終えてから入れる。途中の空の一覧を、別のノートの画像が使わないように
      const idx = {};
      for (const t of await GH.getTree())
        if (t.type === "blob" && /\.(png|jpe?g|gif|webp|svg)$/i.test(t.path)) idx[t.path.split("/").pop()] = idx[t.path.split("/").pop()] || t.path;
      imgIndex = idx;
    }
  } catch {
    imgIndex = null;
  }
  for (const f of slots) {
    const name = f.dataset.img.split("/").pop();
    const path = imgIndex && imgIndex[name];
    try {
      if (!path) throw new Error("not found");
      if (!imgCache[path]) imgCache[path] = URL.createObjectURL(await GH.getBlob(path));
      if (!f.isConnected) return;
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      img.src = imgCache[path];
      img.dataset.action = "md-zoom";
      f.replaceChildren(img);
    } catch {
      f.textContent = "図を読み込めませんでした: " + name;
      f.classList.add("md-fig-miss");
    }
  }
}

/** [[名前]] のリンクを押したとき、Obsidian と同じく名前だけで Vault の中のノートを探して開く
 *  - 一覧は読み終わるまで Promise を共有する。読んでいる途中に押しても、空の一覧で探さない
 *  - [[リサーチ/名前]] のようにフォルダが付いていても、最後の名前で探す */
let noteIndexP = null; // Promise<ノートの名前 → リポジトリ内の場所>
let noteAliasesP = null; // Promise<ノートの別名 → リポジトリ内の場所>
function loadNoteIndex() {
  noteIndexP = noteIndexP || GH.getTree().then((tree) => {
    const idx = {};
    for (const t of tree) {
      if (t.type !== "blob" || !t.path.startsWith(P.vault + "/") || !t.path.endsWith(".md")) continue;
      const k = jaParen(t.path.split("/").pop().replace(/\.md$/, "")); // リンクの文字と同じくかっこを半角にそろえる
      idx[k] = idx[k] || t.path;
    }
    return idx;
  });
  return noteIndexP.catch(() => { noteIndexP = null; return null; });
}
function loadNoteAliases() {
  // ファイル名に無い名前は、frontmatter の aliases から作った対応表で探す (Thinking の brain/vault_build.py が作る)
  noteAliasesP = noteAliasesP || GH.getJSON(P.vault + "/00_索引/_aliases.json", null).then(({ data }) => {
    if (!data) throw new Error("no aliases");
    const al = {};
    for (const [k, v] of Object.entries(data)) al[jaParen(k)] = P.vault + "/" + v;
    return al;
  });
  return noteAliasesP.catch(() => { noteAliasesP = null; return null; });
}
/** ノートが Vault にあるリンクだけを、押せるリンクの見た目 (.ok) にする。無い名前は普通の文字にする。
 *  一覧を読めなかったとき (電波が無いなど) は、どれが無いか分からないので、すべてリンクのまま残す */
async function markWikiLinks(root) {
  const links = [...root.querySelectorAll(".wikilink[data-action]")];
  if (!links.length) return;
  const [idx, al] = await Promise.all([loadNoteIndex(), loadNoteAliases()]);
  for (const b of links) {
    const key = b.dataset.name.split("/").pop().trim();
    if (!idx || idx[key] || (al && al[key])) b.classList.add("ok");
    else b.replaceWith(document.createTextNode(b.textContent));
  }
}
let wikiBusy = false;
async function openWiki(name) {
  if (wikiBusy) return; // 探している途中にもう一度押されたら、何もしない
  wikiBusy = true;
  const t = setTimeout(() => toast("ノートを探しています…", 1500), 300);
  try {
    const key = name.split("/").pop().trim();
    const [idx, al] = await Promise.all([loadNoteIndex(), loadNoteAliases()]);
    const path = (idx && idx[key]) || (al && al[key]);
    clearTimeout(t);
    if (path) {
      // ノートの中のリンクから開いたら、元のノートとその読んでいた位置を覚え、履歴に1つ積む。
      // スマホの「戻る」で前のノートに戻れるように (popstate で noteGoBack を呼ぶ)
      const from = curNote && !$("#modal").hidden ? { path: curNote, top: $("#modal-body").scrollTop } : null;
      if (await openNote(path) && from) {
        noteBack.push(from);
        history.pushState({ ...history.state, modal: true }, "");
      }
      return;
    }
    if (!idx) return toast("ノートの一覧を読めませんでした。電波のある所でもう一度押してください。");
    toast(`「${key}」のノートは Vault にまだありません。`);
  } finally {
    clearTimeout(t);
    wikiBusy = false;
  }
}
// ノートの中のリンクでたどってきた順番。いちばん後ろが、ひとつ前に見ていたノート
const noteBack = [];
let curNote = null;
async function noteGoBack() {
  const prev = noteBack.pop();
  if (!prev) return;
  await openNote(prev.path);
  // 中身を入れ替えるといちばん上に戻す処理 (modalToTop) が次の描画で動くので、その後で読んでいた位置に戻す
  requestAnimationFrame(() => requestAnimationFrame(() => { $("#modal-body").scrollTop = prev.top; }));
}
async function openNote(path) {
  try {
    toast("読み込み中…", 1200);
    const f = await GH.getFile(path);
    if (!f) return toast("ノートが見つかりません。");
    exNoteText[path] = f.text;
    $("#modal").classList.add("paper");
    $("#modal-title").textContent = path.split("/").pop().replace(/\.md$/, "");
    curNote = path;
    // eslint-disable-next-line no-unsanitized/property -- 組み立て済みの HTML。差し込む値は esc() 済みか数値・固定文字 (2026-10-30 に全件確認)
    $("#modal-body").innerHTML =
      `<div class="btn-row ex-note-row"><button class="ghost small" data-action="ex-start" data-k="note" data-id="${esc(path)}">このノートで説明の練習</button></div>` +
      mdToHtml(f.text);
    fillNoteImages($("#modal-body"));
    markWikiLinks($("#modal-body"));
    $("#modal").hidden = false;
    return true;
  } catch (e) {
    toast(e.message);
  }
}

// ---------------------------------------------------------------- イベント
document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-action]");
  if (!el) return;
  const a = el.dataset.action;

  if (a.startsWith("drill-")) return drillAction(a, el);
  if (a === "help") {
    const t = el.parentElement && el.parentElement.nextElementSibling;
    if (t && t.classList.contains("help-text")) { t.hidden = !t.hidden; el.setAttribute("aria-expanded", String(!t.hidden)); }
    return;
  }
  if (a === "setup-save") {
    const owner = $("#s-owner").value.trim();
    const repo = $("#s-repo").value.trim();
    const token = $("#s-token").value.trim();
    if (!owner || !repo || !token) return ($("#setup-msg").textContent = "ユーザー名、リポジトリ名、アクセストークンの3つを入力してください。");
    $("#setup-msg").textContent = "接続できるか確かめています…";
    el.disabled = true;
    try {
      const info = await GH.verify({ owner, repo, token, branch: "main" });
      if (!info.canWrite) throw new Error("このトークンには書き込みの権限がありません。Contents を Read and write にしたトークンを作ってください。");
      GH.saveCfg({ owner, repo, token, branch: info.defaultBranch || "main" });
      $("#setup-msg").textContent = "接続しました: " + info.name;
      setTimeout(boot, 600);
    } catch (e) {
      $("#setup-msg").textContent = "✕ " + e.message;
    }
    el.disabled = false;
    return;
  }

  if (a === "settings") {
    const c = GH.loadCfg() || {};
    $("#modal-title").textContent = "設定";
    $("#modal-body").innerHTML = `<div class="cards">
      <div class="card"><div class="title">接続先のリポジトリ</div><div class="meta">${esc(c.owner || "")}/${esc(c.repo || "")} (${esc(c.branch || "main")})</div></div>
      <div class="card clickable" data-action="force-sync"><div class="title">今すぐ同期</div></div>
      <div class="card clickable" data-action="force-update"><div class="title">アプリを最新版に更新</div><div class="meta">表示が崩れたときに使います</div></div>
      <div class="card clickable" data-action="logout"><div class="title">接続をやり直す</div></div>
    </div>`;
    $("#modal").hidden = false;
    return;
  }
  if (a === "force-sync") { $("#modal").hidden = true; toast("同期しています…"); await syncAll(); toast("同期しました。"); return; }
  if (a === "force-update") {
    $("#modal").hidden = true;
    try {
      if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
      if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    } catch {}
    location.reload();
    return;
  }
  if (a === "logout") { if (confirm("この端末に保存した接続情報を消し、最初の設定画面に戻りますか?")) { GH.clearCfg(); location.reload(); } return; }

  if (a === "capture-ai") doCapture(true);
  else if (a === "capture-raw") doCapture(false);
  else if (a === "mic") toggleMic();
  else if (a === "capture-clip") readClipboardKindle();

  else if (a === "kindle-send") {
    const data = window._sharedKindle;
    if (!data) return toast("共有された内容が見つかりません。もう一度共有してください。");
    const book = ($("#kb-book").value || "").trim() || "書名不明";
    const author = ($("#kb-author").value || "").trim();
    $("#modal").hidden = true;
    window._sharedKindle = null;
    createTask("kindle", book.slice(0, 40), {
      book,
      author,
      asin: ((data.text || "").match(/asin=([A-Z0-9]{10})/i) || [])[1] || ((data.url || "").match(/\/dp\/([A-Z0-9]{10})/i) || [])[1] || "",
      text: data.text,
      format: data.format,
      fileName: data.fileName || "",
      source: data.source || "share",
    });
  }
  else if (a === "kindle-stash") {
    const data = window._sharedKindle;
    if (!data) return toast("共有された内容が見つかりません。もう一度共有してください。");
    const book = ($("#kb-book").value || "").trim() || "書名不明";
    const author = ($("#kb-author").value || "").trim();
    $("#modal").hidden = true;
    window._sharedKindle = null;
    const n = await basketAdd(book, author, data.text);
    toast(`『${book}』のハイライトを${n}件、端末にためました。「引き出し」の「追加する」画面にある「まとめて依頼」で送れます。`, 5000);
    $("#capture-text").value = "";
    renderBasket();
  }
  else if (a === "kindle-flush") basketFlush(el.dataset.book);
  else if (a === "kindle-drop") {
    const b = await basketGet();
    delete b[el.dataset.book];
    await DB.set("kindleBasket", b);
    renderBasket();
  }
  else if (a === "task-research") {
    const q = $("#research-q").value.trim();
    if (!q) return toast("調べたい問いを入力してください。");
    $("#research-q").value = "";
    requestResearch(q, el.dataset.mode === "deep" ? "deep" : "quick");
  }
  else if (a === "rs-open") openResearch(el.dataset.path);
  else if (a === "rv-close") {
    if (history.state && history.state.rv) history.back();
    else closeViewer();
  }
  else if (a === "rs-deep") {
    const q = el.dataset.q || "";
    if (!q) return;
    if (!confirm("同じ問いを標準版で依頼しますか?標準版は今夜調べ、翌朝に結果が届きます。\n\n" + q)) return;
    el.disabled = true;
    if (!$("#rv").hidden) closeViewer();
    await requestResearch(q, "deep");
  }
  else if (a === "rs-approve") {
    const box = el.closest(".card").querySelector("textarea");
    const q = box ? box.value.trim() : "";
    if (!q) return toast("問いが空です。問いを入力してください。");
    el.disabled = true;
    try {
      const { data, sha } = await GH.getJSON(el.dataset.path, null);
      if (!data) toast("依頼が見つかりません。取り消された可能性があります。");
      else if (data.status !== "awaiting_confirm") toast("依頼の状態が変わっています。現在の状態: " + (RS_STATUS[data.status] || data.status));
      else {
        data.status = "approved";
        data.payload = { ...(data.payload || {}), sharpened_question: q };
        data.approved_at = new Date().toISOString();
        await GH.putFile(el.dataset.path, JSON.stringify(data, null, 1), `brain: 調べ物を承認 — ${(data.title || "").slice(0, 40)}`, sha || undefined);
        toast("今夜2時から調べます。結果は翌朝「最近のリサーチ」に届きます。", 5000);
      }
    } catch (e) {
      toast(e.status === 0 ? "電波がないため、送れませんでした。" : "送れませんでした: " + e.message);
    }
    el.disabled = false;
    afterTaskChange();
  }
  else if (a === "note-to-audio") {
    createTask("learn", "音声化: " + el.dataset.title.slice(0, 34), {
      paths: [el.dataset.path],
      topic: el.dataset.title,
      style: learnStyle,
      minutes: 10,
    });
  }
  else if (a === "learn-notes") {
    const paths = $$("#note-list input:checked").map((c) => c.value);
    if (!paths.length) return toast("音声にするノートを選んでください。");
    const first = paths[0].split("/").pop().replace(/\.md$/, "");
    $("#note-picker").open = false;
    $$("#note-list input:checked").forEach((c) => (c.checked = false));
    createTask("learn", "音声化: " + first.slice(0, 30) + (paths.length > 1 ? ` 他${paths.length - 1}件` : ""), {
      paths,
      style: learnStyle,
      minutes: parseInt($("#learn-minutes").value),
    });
  }
  else if (a === "news-detail") { newsDetail(el.dataset.id); }
  else if (a === "rs-pick") setRsPick(el.dataset.mode);
  else if (a === "news-deep") {
    // 調べ方を選ぶ欄を開く・閉じる
    const menu = el.closest(".nd").querySelector(".nd-rs");
    menu.hidden = !menu.hidden;
    el.setAttribute("aria-expanded", String(!menu.hidden));
    if (!menu.hidden) menu.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  else if (a === "news-rs") {
    const it = newsItem(el.dataset.id);
    if (!it) return;
    newsFeedback(it, "deep");
    goResearch(newsResearchQuestion(it, el.dataset.k, el.dataset.i == null ? null : Number(el.dataset.i)));
  }
  else if (a === "book-deep") {
    const b = bookById(el.dataset.id);
    if (!b) return;
    const name = b.ja_title || b.title || "";
    goResearch("『" + name + "』" + (b.author ? "(" + b.author + ")" : "") + "の中心となる主張と、その根拠、反論、その後の研究を調べてほしい。");
  }
  else if (a === "sig-deep") {
    const it = sigById(el.dataset.id);
    if (!it) return;
    goResearch(
      SIG_LABEL + "「" + (it.title || "") + "」" +
      (it.observed_use ? "(実際の使われ方: " + it.observed_use + ")" : "") +
      "。人がなぜこの使い方を始めたのか、どこまで広がりそうかを、似た前例と反証を含めて調べてほしい。"
    );
  }
  else if (a === "news-hide") {
    const it = newsItem(el.dataset.id);
    if (!it) return;
    $("#modal").hidden = true;
    await newsFeedback(it, "hide");
    newsSort[it.id] = { v: "no", d: (newsData && newsData.date) || today() };
    saveNewsSort();
    newsData.items = newsData.items.filter((x) => x.id !== it.id);
    renderNews();
    toast("似た記事は、次回から出にくくなります。");
  }
  else if (a === "book-domain") bookGo(el.dataset.id);
  else if (a === "book-go") {
    bookAt.domain = null;
    navPush();
    drawBooks();
  }
  else if (a === "book-detail") bookDetail(el.dataset.id);
  else if (a === "book-status") setBookStatus(el.dataset.id, el.dataset.s);
  else if (a === "book-rec") {
    const domain = el.dataset.domain || null;
    const d = domain ? ((bookshelf && bookshelf.domains) || []).find((x) => x.id === domain) : null;
    const task = await createTask("books", "本のおすすめ" + (domain ? ": " + ((d && d.label) || domain) : ""), { mode: "recommend", domain, note: null }, { stay: true });
    if (!task) return;
    bookRec = { ...(bookRec || { last: null }), pending: true };
    toast("本のおすすめを依頼しました。AIが選び終えると、この本棚に出ます (目安は10分)。", 5000);
    if (view === "news" && knowSub === "books") drawBooks();
  }
  else if (a === "sig-detail") sigDetail(el.dataset.id);
  else if (a === "sig-rate") setSigFeedback(el.dataset.id, (f) => ({ ...f, rating: f.rating === el.dataset.r ? "" : el.dataset.r }));
  else if (a === "sig-reason") {
    const r = el.dataset.r;
    setSigFeedback(el.dataset.id, (f) => ({ ...f, reasons: (f.reasons || []).includes(r) ? f.reasons.filter((x) => x !== r) : [...(f.reasons || []), r] }));
  }
  else if (a === "sig-panel") {
    const it = sigById(el.dataset.id);
    if (!it) return;
    $("#modal").hidden = true;
    const desc = [it.intended_use && "本来の使い方: " + it.intended_use, it.observed_use && "実際の使われ方: " + it.observed_use, it.why && "仮説: " + it.why].filter(Boolean).join("\n");
    await requestPanel(it.title || "", desc, "signal:" + it.id);
    exploreSub = "panel";
    switchView("explore");
    window.scrollTo(0, 0);
  }
  else if (a === "sig-scan") {
    const task = await createTask("signals", SIG_LABEL + "を探す", {}, { stay: true });
    if (!task) return;
    signalsPending = true;
    toast(SIG_LABEL + "を探す依頼を出しました (目安は20分)。", 5000);
    if (view === "news" && knowSub === "signals") drawSignals();
  }
  else if (a === "panel-send") {
    const subject = $("#panel-subject").value.trim();
    if (!subject) return toast("評価する対象を入力してください。");
    const desc = $("#panel-desc").value.trim();
    $("#panel-subject").value = "";
    $("#panel-desc").value = "";
    requestPanel(subject, desc, "manual");
  }
  else if (a === "panel-open") panelOpen(el.dataset.path);
  else if (a === "news-older") newsOlder();
  else if (a === "sort-start") sortStart();
  else if (a === "sort-pick") sortPick(el.dataset.v, el.dataset.r);
  else if (a === "sort-undo") sortUndo();
  else if (a === "sort-summary") sortSummary();
  else if (a === "intu-start") intuStart(el.dataset.id);
  else if (a === "intu-conf") intuLock(el.dataset.c);
  else if (a === "intu-hint") intuHint(el.dataset.h);
  else if (a === "intu-save") intuSave();
  else if (a === "news-reload") { newsDay = null; newsData = null; newsDays = null; renderNews(); }
  else if (a === "news-more") { newsShowAll = true; renderNews(); }
  else if (a === "task-connect") createTask("connect", "ノートの関係を探す", { mode: "connect_dots" });
  else if (a === "task-lint") createTask("lint", "ノートの不備を点検", { mode: "weekly_lint" });
  else if (a === "task-learn") {
    const topic = $("#learn-topic").value.trim();
    if (!topic) return toast("テーマを入力してください。");
    $("#learn-topic").value = "";
    createTask("learn", topic.slice(0, 40), { topic, style: learnStyle, minutes: parseInt($("#learn-minutes").value) });
  }


  else if (a === "run-worker") runWorker();
  else if (a === "run-now") {
    toast("実行ログを開きます。処理が止まっているときは、そこから手動で実行できます。", 5000);
    window.open("https://claude.ai/code/routines", "_blank", "noopener");
  }
  else if (a === "task-sheet") openTaskSheet();
  else if (a === "rs-size") {
    rsSize = el.dataset.s;
    localStorage.setItem("brain.rs.size", rsSize);
    rsPage = 0;
    renderResearchResults();
  }
  else if (a === "rs-page") {
    rsPage += Number(el.dataset.d);
    await renderResearchResults();
    $("#research-results").scrollIntoView({ block: "start", behavior: "smooth" });
  }
  else if (a === "goto") { switchView(el.dataset.view); window.scrollTo(0, 0); }
  else if (a === "sub-back") {
    if (view === "drill" && drillRun) return history.back(); // 練習は、端末の「戻る」と同じく1つ前の画面に戻す
    switchView(VIEW_PARENT[view] || "news");
    window.scrollTo(0, 0);
  }

  else if (a === "cancel-task") {
    if (!confirm(`この依頼を取り消しますか?\n\n${el.dataset.name}`)) return;
    el.disabled = true;
    try {
      await GH.deleteFile(el.dataset.path, `brain: 依頼をキャンセル ${el.dataset.name}`);
      toast("依頼を取り消しました。");
    } catch (e) {
      toast(e.status === 0 ? "電波がないため、取り消せませんでした。" : "失敗: " + e.message);
    }
    el.disabled = false;
    afterTaskChange();
  }

  else if (a === "delete-file") {
    const label = el.dataset.label || el.dataset.path;
    if (!confirm(`削除しますか?\n\n${label}\n\nGitHubの変更履歴には残るため、後から元に戻せます。`)) return;
    el.disabled = true;
    try {
      await GH.deleteFile(el.dataset.path, `brain: 削除 ${label}`);
      toast("削除しました。");
    } catch (e) {
      toast(e.status === 0 ? "電波がないため、削除できませんでした。" : "失敗: " + e.message);
    }
    el.disabled = false;
    afterTaskChange();
  }

  else if (a === "audio-delete-all") {
    const title = el.dataset.title;
    if (!confirm(`この音声を削除しますか?\n\n${title}\n\n端末とGitHubの両方から消えます。`)) return;
    el.disabled = true;
    try {
      await DB.audioDel(el.dataset.file);
      await GH.deleteFile(`${P.audioDir}/${el.dataset.file}`, `brain: 音声を削除 ${title}`).catch(() => {});
      playlist = await GH.updateJSON(
        P.playlist, [],
        (list) => (Array.isArray(list) ? list : []).filter((x) => x.id !== el.dataset.id),
        `brain: プレイリストから削除 ${title}`
      );
      await DB.set("playlist", playlist);
      toast("削除しました。");
    } catch (e) {
      toast(e.status === 0 ? "電波がないため、削除できませんでした。" : "失敗: " + e.message);
    }
    el.disabled = false;
    renderLearn();
  }

  else if (a === "audio-dl") downloadAudio(el.dataset.file, el.dataset.title);
  else if (a === "audio-del") { await DB.audioDel(el.dataset.file); renderLearn(); }
  else if (a === "play") play(el.dataset.file, el.dataset.title);
  else if (a === "player-close") {
    const p = $("#player-audio");
    p.pause();
    if (p._url) { URL.revokeObjectURL(p._url); p._url = null; }
    p.removeAttribute("src");
    $("#player").hidden = true;
    document.body.classList.remove("has-player");
  }

  else if (a === "ex-start") exStart(el.dataset.k, el.dataset.id);
  else if (a === "ex-paste") exPasteModal(el.dataset.id, "");
  else if (a === "md-zoom") el.classList.toggle("zoom");
  else if (a === "ex-next") { if (exPicked) exPicked = null; else exTodayShift++; drawExplain(); }
  else if (a === "ex-pick-open") exPickOpen();
  else if (a === "ex-pick") exPick(el.dataset.id);
  else if (a === "owned-detail") {
    const o = (bookOwned || []).find((x) => x.title === el.dataset.id);
    if (!o) return;
    $("#modal-title").textContent = "手元にある本";
    $("#modal-body").innerHTML = `<div class="kn-detail"><h3 class="kn-d-title">${esc(o.title)}</h3>
      <div class="kn-d-meta">${esc([o.author, o.format === "kindle" ? "Kindle" : o.source === "amazon" ? "紙の本" : "本棚の写真から", o.bought && o.bought + "年に購入"].filter(Boolean).join(" · "))}</div>
      <div class="btn-row" id="owned-btns"><button class="primary" data-action="ex-start" data-k="owned" data-id="${esc(o.title)}">説明の練習</button></div></div>`;
    $("#modal").hidden = false;
    addBookNoteButton(o, "#owned-btns");
  }
  else if (a === "ex-send") exSend(el.dataset.id);
  else if (a === "ex-open") exOpen(el.dataset.path);
  else if (a === "ex-drop") {
    explainOpen = (explainOpen || []).filter((y) => y.id !== el.dataset.id);
    DB.set("explainOpen", explainOpen);
    drawExplain();
  }
  else if (a === "ex-clip") {
    try {
      $("#ex-record").value = await navigator.clipboard.readText();
    } catch {
      toast("コピーした内容を読めませんでした。入力欄を長押しして貼り付けてください。", 5000);
    }
  }
  else if (a === "think-open") {
    const topic = $("#think-topic").value.trim();
    if (!topic) return toast("テーマを入力してください。");
    const text = THINK_PROMPT(topic);
    try {
      await navigator.clipboard.writeText(text);
      toast("指示文をコピーしました。ClaudeアプリのCodeタブに貼り付けて送信してください。", 5000);
    } catch {
      $("#modal-title").textContent = "この文をコピーしてClaudeに送ってください";
      $("#modal-body").innerHTML = `<textarea rows="14" readonly>${esc(text)}</textarea>`;
      $("#modal").hidden = false;
      return;
    }
    setTimeout(() => window.open("https://claude.ai/code", "_blank", "noopener"), 400);
  }

  else if (a === "open-note") openNote(el.dataset.path);
  else if (a === "open-wiki") openWiki(el.dataset.name);
  else if (a === "dr-open") {
    if ($("#drawer-root").classList.contains("pulling")) return;
    delete drawerScroll[el.dataset.name]; // 一覧から開き直したときは上から見せる
    pullDrawer(el).then((z) => { drawerGo({ d: el.dataset.name, b: null, c: null }); endPull(z); });
  }
  else if (a === "dr-listen") playFrameAudio(el.dataset.word);
  else if (a === "dr-listen-make") requestFrameAudio(el.dataset.word);
  else if (a === "dr-listen-wait") toast("音声解説を作成中です。完成すると、このボタンが「音声解説を聞く」に変わります。", 4000);
  else if (a === "dr-card") drawerGo({ b: el.dataset.b, c: Number(el.dataset.i) });
  else if (a === "dr-go") {
    drawerGo(drawerAt.c !== null ? { b: null, c: null } : { d: null, b: null, c: null });
  }
  else if (a === "modal-close") closeModal();
});

$("#know-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  setKnowSub(b.dataset.know);
  navPush();
  window.scrollTo(0, 0);
  renderKnow();
});
$("#explore-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  setExploreSub(b.dataset.ex);
  navPush();
  window.scrollTo(0, 0);
  renderExploreAll();
});
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
// ---------------------------------------------------------------- 横スワイプで面を切り替える
// 知る (ニュース/本/特異点)・調べる (深掘り/パネル)で、左右に払うと隣の面へ移る
// ニュースの記事を開いているときは、左右に払うと前後の記事へ移る
// 引き出しのカードを開いているときは、左右に払うと前後のカードへ移る
const SWIPE_SUBS = {
  news: { order: ["news", "books", "signals"], cur: () => knowSub, go: (k) => { setKnowSub(k); renderKnow(); } },
  explore: { order: ["research", "panel"], cur: () => exploreSub, go: (k) => { setExploreSub(k); renderExploreAll(); } },
};
let swipe = null;
document.addEventListener("touchstart", (e) => {
  swipe = null;
  const nd = !$("#modal").hidden && $("#modal-body .nd[data-news-id]");
  const card = view === "drawer" && drawerAt.c !== null && $("#modal").hidden;
  if (e.touches.length !== 1 || !$("#rv").hidden) return;
  if (!nd && !card && (!SWIPE_SUBS[view] || !$("#modal").hidden)) return;
  // 入力欄や横にスクロールする場所の上では切り替えない
  if (e.target.closest("input, textarea, select, audio, [data-noswipe]")) return;
  for (let el = e.target; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 2 && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) return;
  }
  const t = e.touches[0];
  swipe = { x: t.clientX, y: t.clientY, at: Date.now(), newsId: nd ? nd.dataset.newsId : "", card };
}, { passive: true });
document.addEventListener("touchend", (e) => {
  if (!swipe) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  const quick = Date.now() - swipe.at < 700;
  const newsId = swipe.newsId, card = swipe.card;
  swipe = null;
  if (!quick || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
  if (newsId) return newsStep(newsId, dx < 0 ? 1 : -1);
  if (card) return drawerStep(dx < 0 ? 1 : -1);
  const S = SWIPE_SUBS[view];
  if (!S) return;
  const i = S.order.indexOf(S.cur());
  const next = S.order[i + (dx < 0 ? 1 : -1)];
  if (!next) return;
  S.go(next);
  navPush();
  window.scrollTo(0, 0);
  const sec = $("#view-" + view);
  sec.classList.remove("swipe-l", "swipe-r");
  void sec.offsetWidth; // アニメーションをやり直す
  sec.classList.add(dx < 0 ? "swipe-l" : "swipe-r");
}, { passive: true });


$("#kind-toggle").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  captureKind = b.dataset.kind;
  $$("#kind-toggle button").forEach((x) => x.classList.toggle("active", x === b));
  const hint = $("#capture-hint");
  hint.hidden = captureKind !== "kindle";
  hint.textContent = "Chromeで read.amazon.co.jp/notebook を開き、本のページ全体をコピーしてから「クリップボードから読む」を押します。";
  $("#btn-clip").hidden = captureKind !== "kindle";
  if (captureKind === "kindle") $("#capture-text").placeholder = "Kindleノートブックからコピーした文章か、共有されたハイライトを貼り付ける";
  else $("#capture-text").placeholder = "文字で入力するか、キーボードのマイクで音声入力する";
});
$("#style-toggle").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  learnStyle = b.dataset.style;
  $$("#style-toggle button").forEach((x) => x.classList.toggle("active", x === b));
});
$("#rs-notes").addEventListener("toggle", (e) => {
  if (e.target.open) renderResearchNotes();
});
$("#note-picker").addEventListener("toggle", (e) => {
  if (e.target.open && !noteTree) loadNoteTree();
});
$("#note-search").addEventListener("input", (e) => {
  if (noteTree) renderNoteList(e.target.value);
});

$("#speed-toggle").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  speed = parseFloat(b.dataset.s);
  localStorage.setItem("brain_speed", String(speed));
  $$("#speed-toggle button").forEach((x) => x.classList.toggle("active", x === b));
  const p = $("#player-audio"); if (p) p.playbackRate = speed;
});

// ---------------------------------------------------------------- 音声入力
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
if (SR && window.isSecureContext) { const m = $("#btn-mic"); if (m) m.hidden = false; }
function toggleMic() {
  if (rec) { rec.stop(); return; }
  rec = new SR();
  rec.lang = "ja-JP"; rec.continuous = true; rec.interimResults = false;
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++)
      if (e.results[i].isFinal) $("#capture-text").value += e.results[i][0].transcript;
  };
  rec.onend = () => { rec = null; $("#btn-mic").classList.remove("rec"); };
  rec.onerror = () => toast("音声を文字にできませんでした。キーボードのマイクを使ってください。");
  rec.start();
  $("#btn-mic").classList.add("rec");
}

// ---------------------------------------------------------------- ライフサイクル
window.addEventListener("online", () => { setNet(true); syncAll(); });
window.addEventListener("offline", () => setNet(false));
document.addEventListener("visibilitychange", () => { if (!document.hidden) syncAll(); });
// 依頼が動いている間は、1分ごとに状況を読み直す (画面を見ているときだけ)
setInterval(() => {
  if (document.hidden || !GH.configured() || !taskState.list.length) return;
  if (view === "explore") refresh();
  else loadTaskState();
}, 60000);

boot();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
