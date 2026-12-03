/* === Pokrov v10: TemplatesModule — шаблоны парсинга столов ============= */
/* Каждый шаблон — один вид стола. Данные: AppStore "parser.tpl":
   { active, list:[{name, zones:[{key,label,x,y,w,h}]}] }
   Картинки-референсы живут в рантайме (blob-URL) и в папке проекта
   templates/{имя}/1.img …; в AppStore не хранятся (лимит localStorage).   */
const TplModule = (function(){
  "use strict";

  const KEY = "parser.tpl";
  const ZONE_DEFS = [
    ["title", "Заголовок"],
    ["pot", "Банк"],
    ["board", "Борд"],
    ["heroCards", "Карты героя"],
    ["actions", "Кнопки действий"]
  ];
  const SEAT_RE = /^seats\.(\d+)$/;
  const NAMES = { title:"Заголовок", pot:"Банк", board:"Борд",
                  heroCards:"Карты героя", actions:"Кнопки действий" };

  let data = AppStore.get(KEY) || { active:-1, list:[] };
  let mode = "edit";      /* edit | review */
  let frame = 0;          /* текущий кадр карусели */
  let selIdx = -1;        /* выбранная зона */
  let root = null, tip = null;
  let stageEl = null, zonesLayer = null, jsonEl = null;

  /* ---------- хранение и утилиты ---------- */
  function persist(){
    const lite = { active: data.active,
                   list: data.list.map(t => ({ name: t.name, zones: t.zones })) };
    AppStore.set(KEY, lite);
  }
  function cur(){ return data.list[data.active] || null; }
  function clamp(v,a,b){ return Math.min(b, Math.max(a, v)); }
  function pct(v){ return (v * 100).toFixed(2) + "%"; }
  function el(tag, cls, text){
    const n = document.createElement(tag);
    if(cls) n.className = cls;
    if(text != null) n.textContent = text;
    return n;
  }
  function btn(text, fn, ghost){
    const b = el("button", ghost ? "ghost" : "", text);
    b.type = "button"; b.addEventListener("click", fn);
    return b;
  }

  /* ---------- мягкая загрузка из папки проекта (нужен http-сервер) ----- */
  function loadFrameImages(t){
    return new Promise(res => {
      if(t.imgs && t.imgs.length) return res();
      t.imgs = [];
      const base = "templates/" + encodeURIComponent(t.name) + "/";
      (function step(i){
        fetch(base + i + ".img").then(r => {
          if(!r.ok) return res();
          return r.blob().then(b => { t.imgs.push(URL.createObjectURL(b)); step(i + 1); });
        }).catch(() => res());
      })(1);
    });
  }
  function loadTemplateFromServer(t){
    return loadFrameImages(t).then(() => {
      if(t.zones && t.zones.length) return;
      const base = "templates/" + encodeURIComponent(t.name) + "/";
      return fetch(base + "template.json").then(r => r.ok ? r.json() : Promise.reject())
        .then(j => { if(j && Array.isArray(j.zones)) t.zones = j.zones; })
        .catch(() => {});
    });
  }

  /* ---------- монтирование и режимы ---------- */
  function mount(node){
    root = node;
    if(!tip){ tip = el("div","tpl-tip"); document.body.appendChild(tip); }
    render();
  }
  function bindModes(){
    const e = document.getElementById("tpl-mode-edit");
    const r = document.getElementById("tpl-mode-review");
    if(!e || !r) return;
    const upd = () => {
      e.classList.toggle("active", mode === "edit");
      r.classList.toggle("active", mode === "review");
    };
    e.addEventListener("click", () => { mode = "edit"; upd(); render(); });
    r.addEventListener("click", () => { mode = "review"; upd(); render(); });
    upd();
  }
  function render(){
    if(!root) return;
    bindModes();
    root.innerHTML = "";
    root.appendChild(buildToolbar());
    root.appendChild(mode === "edit" ? buildEdit() : buildReview());
  }

  /* ---------- панель шаблонов ---------- */
  function buildToolbar(){
    const row = el("div","tpl-row");
    const sel = el("select");
    data.list.forEach((t,i) => {
      const o = el("option","",t.name); o.value = i; sel.appendChild(o);
    });
    sel.value = String(data.active);
    sel.addEventListener("change", () => {
      data.active = Number(sel.value); frame = 0;
      const t = cur(); if(t) loadTemplateFromServer(t).then(render);
      persist();
    });
    if(!data.list.length) sel.disabled = true;
    row.appendChild(sel);
    row.appendChild(btn("+ шаблон", () => {
      const name = prompt("Название шаблона (вид стола):", "Rush 5max");
      if(!name) return;
      data.list.push({ name, imgs: [], zones: [] });
      data.active = data.list.length - 1; frame = 0; selIdx = -1;
      persist(); render();
    }));
    row.appendChild(btn("Переименовать", () => {
      const t = cur(); if(!t) return;
      const name = prompt("Новое название:", t.name);
      if(!name) return;
      t.name = name; persist(); render();
    }, true));
    row.appendChild(btn("Удалить", () => {
      const t = cur(); if(!t) return;
      if(!confirm("Удалить шаблон «" + t.name + "»?")) return;
      data.list.splice(data.active, 1);
      data.active = data.list.length ? Math.min(data.active, data.list.length - 1) : -1;
      frame = 0; selIdx = -1; persist(); render();
    }, true));
    row.appendChild(el("span","tpl-hint", cur() ? "" : "Шаблонов пока нет — создай первый."));
    return row;
  }

  /* ---------- узел зоны ---------- */
  function zoneNode(z, i, stage){
    const n = el("div","tpl-zone" + (i === selIdx ? " sel" : ""));
    n.style.left = pct(z.x); n.style.top = pct(z.y);
    n.style.width = pct(z.w); n.style.height = pct(z.h);
    n.appendChild(el("span","tpl-tag", z.label || z.key));
    if(mode === "edit"){
      const h = el("span","tpl-handle");
      n.appendChild(h);
      n.addEventListener("mousedown", e => startDrag(e, z, i, stage, false));
      h.addEventListener("mousedown", e => { e.stopPropagation(); startDrag(e, z, i, stage, true); });
    } else {
      n.addEventListener("mouseenter", e => showTip(z, e));
      n.addEventListener("mousemove", moveTip);
      n.addEventListener("mouseleave", hideTip);
    }
    return n;
  }
  function startDrag(e, z, idx, stage, resize){
    e.preventDefault(); e.stopPropagation();
    selIdx = idx; refreshSel();
    const r = stage.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY;
    const ox = z.x, oy = z.y, ow = z.w, oh = z.h;
    function mm(ev){
      const dx = (ev.clientX - sx) / r.width, dy = (ev.clientY - sy) / r.height;
      if(resize){
        z.w = clamp(ow + dx, .02, 1 - z.x);
        z.h = clamp(oh + dy, .02, 1 - z.y);
      }else{
        z.x = clamp(ox + dx, 0, 1 - z.w);
        z.y = clamp(oy + dy, 0, 1 - z.h);
      }
      const n = zonesLayer && zonesLayer.children[idx];
      if(n){
        n.style.left = pct(z.x); n.style.top = pct(z.y);
        n.style.width = pct(z.w); n.style.height = pct(z.h);
      }
      if(jsonEl && cur()) jsonEl.value = JSON.stringify(cur().zones, null, 2);
    }
    function up(){
      document.removeEventListener("mousemove", mm);
      document.removeEventListener("mouseup", up);
      persist();
    }
    document.addEventListener("mousemove", mm);
    document.addEventListener("mouseup", up);
  }
  function renderZones(){
    if(!zonesLayer) return;
    const t = cur();
    zonesLayer.innerHTML = "";
    (t ? t.zones : []).forEach((z,i) => zonesLayer.appendChild(zoneNode(z, i, stageEl)));
    refreshSel();
  }
  function refreshSel(){
    if(!zonesLayer) return;
    [...zonesLayer.children].forEach((n,i) => n.classList.toggle("sel", i === selIdx));
    if(jsonEl && cur()) jsonEl.value = JSON.stringify(cur().zones, null, 2);
  }

  /* ---------- подсказки (обзор): имя параметра + считанное значение ---- */
  function showTip(z, e){
    const r = (window.TableParserModule || {}).readout || {};
    const isSeat = SEAT_RE.test(z.key);
    const v = isSeat ? r.seats : (r[z.key] || null);
    const nm = NAMES[z.key] || (isSeat ? "Сит " + z.key.split(".")[1] : z.key);
    tip.textContent = nm + " (" + z.key + "): " + (v == null ? "не читалось" : v);
    tip.style.display = "block"; moveTip(e);
  }
  function moveTip(e){
    tip.style.left = (e.clientX + 14) + "px";
    tip.style.top = (e.clientY + 14) + "px";
  }
  function hideTip(){ tip.style.display = "none"; }

  /* ---------- режим редактирования ---------- */
  function buildEdit(){
    const t = cur();
    if(!t) return el("div","tpl-hint","Создай шаблон кнопкой «+ шаблон».");
    if(!t._loaded){
      t._loaded = true;
      loadTemplateFromServer(t).then(() => { if(root) render(); });
    }
    const box = el("div","tpl-edit");
    const fb = el("div","tpl-framebar");
    fb.appendChild(btn("◀", () => { if(frame > 0){ frame--; render(); } }, true));
    fb.appendChild(el("span","tpl-count",
      (t.imgs || []).length ? (frame + 1) + "/" + t.imgs.length : "нет кадров"));
    fb.appendChild(btn("▶", () => {
      if(frame < (t.imgs || []).length - 1){ frame++; render(); } }, true));
    const file = el("input"); file.type = "file"; file.accept = "image/*";
    file.multiple = true; file.style.display = "none";
    file.addEventListener("change", () => {
      t.imgs = t.imgs || [];
      [...file.files].forEach(f => t.imgs.push(URL.createObjectURL(f)));
      frame = t.imgs.length - 1;
      render();
    });
    fb.appendChild(btn("+ картинки", () => file.click()));
    fb.appendChild(file);
    fb.appendChild(btn("Удалить кадр", () => {
      if(!(t.imgs || []).length) return;
      t.imgs.splice(frame, 1); frame = Math.max(0, frame - 1); render();
    }, true));
    box.appendChild(fb);

    const grid = el("div","tpl-grid");
    const left = el("div");
    stageEl = el("div","tpl-stage");
    if((t.imgs || []).length){
      const img = el("img"); img.src = t.imgs[frame] || t.imgs[0]; img.alt = "";
      img.draggable = false;
      stageEl.appendChild(img);
      zonesLayer = el("div","tpl-zones");
      zonesLayer.style.cssText = "position:absolute;inset:0;";
      t.zones.forEach((z,i) => zonesLayer.appendChild(zoneNode(z, i, stageEl)));
      stageEl.appendChild(zonesLayer);
      img.addEventListener("mousedown", () => { selIdx = -1; refreshSel(); });
    } else {
      zonesLayer = null;
      stageEl.appendChild(el("div","tpl-hint","Загрузи референсные картинки стола."));
    }
    left.appendChild(stageEl);

    const zl = el("div","tpl-zonelist");
    ZONE_DEFS.forEach(([k, label]) => {
      zl.appendChild(btn("+ " + label, () => {
        t.zones.push({ key:k, label, x:.3, y:.3, w:.4, h:.12 });
        selIdx = t.zones.length - 1; persist(); syncJson(); renderZones();
      }, true));
    });
    zl.appendChild(btn("+ сит", () => {
      let n = 1;
      t.zones.forEach(z => { const m = z.key.match(SEAT_RE); if(m) n = Math.max(n, +m[1] + 1); });
      t.zones.push({ key:"seats." + n, label:"Сит " + n, x:.4, y:.45, w:.1, h:.08 });
      selIdx = t.zones.length - 1; persist(); syncJson(); renderZones();
    }, true));
    t.zones.forEach((z,i) => {
      zl.appendChild(btn((z.label || z.key) + " ✕", () => {
        t.zones.splice(i, 1); selIdx = -1; persist(); syncJson(); renderZones();
      }, true));
    });
    left.appendChild(zl);

    const act = el("div","tpl-row");
    act.appendChild(btn("Вычислить", () => compute(t)));
    act.appendChild(btn("Сохранить", () => saveProject(t)));
    left.appendChild(act);
    left.appendChild(el("p","tpl-hint",
      "Координаты относительные (0..1 от области стола) — при изменении масштаба захвата зоны адаптируются. Двигай зоны мышью, тяни за жёлтый маркер для размера."));
    const right = el("div");
    right.appendChild(el("p","tpl-hint","JSON зон (редактируется вручную, синхронизирован с мышью):"));
    jsonEl = el("textarea","tpl-json");
    jsonEl.value = JSON.stringify(t.zones, null, 2);
    let tmr = null;
    jsonEl.addEventListener("input", () => {
      clearTimeout(tmr);
      tmr = setTimeout(() => {
        try{
          const arr = JSON.parse(jsonEl.value);
          if(Array.isArray(arr)){
            t.zones = arr; persist(); selIdx = -1;
            jsonEl.classList.remove("tpl-json-err"); renderZones();
          }
        }catch(e){ jsonEl.classList.add("tpl-json-err"); }
      }, 350);
    });
    right.appendChild(jsonEl);
    grid.appendChild(left); grid.appendChild(right);
    box.appendChild(grid);
    return box;
  }
  function syncJson(){
    if(jsonEl && cur()) jsonEl.value = JSON.stringify(cur().zones, null, 2);
  }

  /* ---------- «Вычислить»: детектор белых карт-прямоугольников ---------- */
  function compute(t){
    if(!(t.imgs || []).length){ alert("Сначала загрузи референсные картинки."); return; }
    const s = prompt("Сколько ситов у стола? (5 — Rush, 9 — ФТ)", t.seatCount || "5");
    if(!s) return;
    t.seatCount = (+s === 9) ? 9 : 5;
    const found = { board: [], hero: [] };
    Promise.all(t.imgs.map(src => analyzeImage(src).catch(() => null))).then(rs => {
      rs.forEach(r => {
        if(!r) return;
        if(r.board) found.board.push(r.board);
        if(r.hero) found.hero.push(r.hero);
      });
      const zb = medianBox(found.board);
      const zh = medianBox(found.hero);
      if(zb) upsert(t, "board", "Борд", zb);
      if(zh) upsert(t, "heroCards", "Карты героя", zh);
      if(zb) upsert(t, "pot", "Банк", { x:.30, y:Math.max(0, zb.y - .16), w:.40, h:.12 });
      upsert(t, "title", "Заголовок", { x:0, y:0, w:1, h:.09 });
      if(zh) upsert(t, "actions", "Кнопки действий",
        { x:.22, y:Math.min(.86, zh.y + zh.h + .02), w:.56, h:.12 });
      laySeats(t);
      selIdx = -1; persist(); syncJson(); renderZones();
    });
  }
  function upsert(t, key, label, b){
    const i = t.zones.findIndex(z => z.key === key);
    const z = { key, label, x:b.x, y:b.y, w:b.w, h:b.h };
    if(i >= 0) t.zones[i] = z; else t.zones.push(z);
  }
  function medianBox(arr){
    if(!arr.length) return null;
    const f = k => {
      const xs = arr.map(b => b[k]).sort((a,b) => a - b);
      return xs[Math.floor(xs.length / 2)];
    };
    return { x:f("x"), y:f("y"), w:f("w"), h:f("h") };
  }
  function laySeats(t){
    const n = t.seatCount || 5;
    for(let i = 1; i <= n; i++){
      const a = -Math.PI / 2 + i * 2 * Math.PI / n; /* последний сит — снизу по центру (герой) */
      const cx = .5 + .36 * Math.cos(a);
      const cy = .5 - .28 * Math.sin(a);
      upsert(t, "seats." + i, "Сит " + i,
        { x: clamp(cx - .05, 0, .94), y: clamp(cy - .035, 0, .92), w:.10, h:.07 });
    }
  }
  function analyzeImage(src){
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => {
        try{
          const W = 400, H = Math.max(1, Math.round(img.naturalHeight * W / img.naturalWidth));
          const c = document.createElement("canvas");
          c.width = W; c.height = H;
          const g = c.getContext("2d");
          g.drawImage(img, 0, 0, W, H);
          const d = g.getImageData(0, 0, W, H).data;
          const isW = (x, y) => {
            const i = (y * W + x) * 4;
            return d[i] > 205 && d[i + 1] > 205 && d[i + 2] > 205;
          };
          const rows = new Array(H).fill(0);
          for(let y = 0; y < H; y++)
            for(let x = 0; x < W; x++) if(isW(x, y)) rows[y]++;
          const bands = [];
          let y0 = -1;
          for(let y = 0; y <= H; y++){
            const on = y < H && rows[y] > W * .04;
            if(on && y0 < 0) y0 = y;
            if(!on && y0 >= 0){
              const cols = new Array(W).fill(0);
              for(let yy = y0; yy < y; yy++)
                for(let x = 0; x < W; x++) if(isW(x, yy)) cols[x]++;
              let x0 = -1;
              for(let x = 0; x <= W; x++){
                const con = x < W && cols[x] > (y - y0) * .4;
                if(con && x0 < 0) x0 = x;
                if(!con && x0 >= 0){
                  if(x - x0 > 8 && y - y0 > 8)
                    bands.push({ x:x0 / W, y:y0 / H, w:(x - x0) / W, h:(y - y0) / H });
                  x0 = -1;
                }
              }
              y0 = -1;
            }
          }
          const cy = b => b.y + b.h / 2;
          const board = bands.filter(b => cy(b) > .18 && cy(b) < .55)
            .sort((a,b) => b.w - a.w)[0] || null;
          const hero = bands.filter(b => cy(b) >= .55)
            .sort((a,b) => Math.abs(cy(a) - .85) - Math.abs(cy(b) - .85))[0] || null;
          res({ board, hero });
        }catch(e){ rej(e); }
      };
      img.onerror = rej;
      img.src = src;
    });
  }

  /* ---------- сохранение в проект ---------- */
  function saveProject(t){
    const json = JSON.stringify({ name:t.name, seatCount:t.seatCount || 5, zones:t.zones }, null, 2);
    const blobs = [];
    Promise.all((t.imgs || []).map((src,i) =>
      fetch(src).then(r => r.blob()).then(b => { blobs[i] = b; }).catch(() => {})
    )).then(() => {
      const f = new FormData();
      f.append("name", t.name);
      f.append("template.json", new Blob([json], { type:"application/json" }), "template.json");
      blobs.forEach((b,i) => { if(b) f.append("images", b, (i + 1) + ".img"); });
      fetch("/api/templates/save", { method:"POST", body:f })
        .then(r => { if(r.ok){ alert("Сохранено: templates/" + t.name + "/"); return; }
                     fallbackDownload(t, json, blobs); })
        .catch(() => fallbackDownload(t, json, blobs));
    });
  }
  function fallbackDownload(t, json, blobs){
    download(t.name + ".template.json", json, "application/json");
    (blobs || []).forEach((b,i) => { if(b) download((i + 1) + ".img", b, "image/png"); });
    alert("Локального сервера для сохранения нет — файлы скачаны. Разложи их в папку templates/" + t.name + "/ рядом с проектом.");
  }
  function download(name, data, mime){
    const blob = data instanceof Blob ? data : new Blob([data], { type:mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }

  /* ---------- режим обзора ---------- */
  function buildReview(){
    const t = cur();
    if(!t) return el("div","tpl-hint","Нет шаблонов для обзора.");
    if(!t._loaded){
      t._loaded = true;
      loadTemplateFromServer(t).then(() => { if(root) render(); });
    }
    const box = el("div","tpl-review");
    const fb = el("div","tpl-framebar");
    fb.appendChild(btn("◀", () => { if(frame > 0){ frame--; render(); } }, true));
    fb.appendChild(el("span","tpl-count",
      (t.imgs || []).length ? (frame + 1) + "/" + t.imgs.length : "нет кадров"));
    fb.appendChild(btn("▶", () => {
      if(frame < (t.imgs || []).length - 1){ frame++; render(); } }, true));
    box.appendChild(fb);
    const stage = el("div","tpl-stage");
    if((t.imgs || []).length){
      const img = el("img"); img.src = t.imgs[frame] || t.imgs[0]; img.alt = "";
      img.draggable = false;
      stage.appendChild(img);
      const layer = el("div","tpl-zones");
      layer.style.cssText = "position:absolute;inset:0;";
      t.zones.forEach((z,i) => layer.appendChild(zoneNode(z, i, stage)));
      stage.appendChild(layer);
    } else {
      stage.appendChild(el("div","tpl-hint","Референсы не загружены (загрузи их в режиме редактирования)."));
    }
    box.appendChild(stage);
    return box;
  }

  /* ---------- автоподключение: страница парсера грузится динамически --- */
  setInterval(() => {
    const n = document.getElementById("tpl-root");
    if(n && n !== root) mount(n);
  }, 400);

  window.TplModule = {
    mount, refresh: render,
    data: () => data,
    setMode: m => { mode = (m === "review") ? "review" : "edit"; render(); }
  };
  return window.TplModule;
})();
