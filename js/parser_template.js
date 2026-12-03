/* parser_template.js — Pokrov v15: отладка шаблонов парсинга столов.
   Панель опций сверху (компактно): выпадающий список шаблонов
   (templates/{имя}.template.json) + кнопка «Загрузить картинку».
   Ниже — картинка во всю ширину как фоновая подложка; поверх неё зоны
   шаблона, которые МОЖНО редактировать: перетаскивание мышью, растягивание
   за маркер, выбор кликом. Области игроков раскрывают суб-зоны из
   templates/player.template.json: координаты суб-зон относительные внутри
   сита и общие для всех экземпляров; размер сита (w/h в том же файле)
   тоже общий — в zones шаблона стола у ситов хранится только позиция.
   Кнопка «Посчитать» вызывает чтение ситуации
   TableParserModule по зонам шаблона. Ниже JSON-редакторы: слева
   {имя}.template.json и player.template.json (редактируются вживую),
   справа — вычитанные данные стола; под каждым кнопка «Скачать».
   Наведение на область — подсказка: имя параметра и считанное значение. */
const ParserTemplateModule = (function(){
  "use strict";

  let root = null, sel = null, stage = null, layer = null, img = null, pick = null;
  let tplEl = null, plEl = null, dataEl = null, tip = null, fnameEl = null;
  let name = null, tpl = null, ptpl = null, last = null;
  let tmr = null, ptmr = null, selKey = null, drag = null, items = [];

  const SEAT_RE = /^seats\.(\d+)$/;
  const DEFAULT_PLAYER =
    '{"name":"player","w":0.13,"h":0.095,"zones":{"nick":{"label":"Ник","x":0.10,"y":0.05,"w":0.55,"h":0.28},' +
    '"stack":{"label":"Стек","x":0.10,"y":0.40,"w":0.55,"h":0.30},' +
    '"cards":{"label":"Карты","x":0.68,"y":0.05,"w":0.30,"h":0.55},' +
    '"vpip":{"label":"VPIP","x":0.68,"y":0.65,"w":0.30,"h":0.28}}}';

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
  function clamp(v, a, b){ return Math.min(b, Math.max(a, v)); }
    /* округление всех координат до 3 знаков */
  function r3(v){ return Math.round(v * 1000) / 1000; }

  function download(fname, data, mime){
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
  }

  function mount(node){
    root = node;
    if(!tip){ tip = el("div", "pt-tip"); document.body.appendChild(tip); }
    build();
    refreshNames();
  }

  /* ---------- построение страницы ---------- */
  function build(){
    root.innerHTML = "";
    /* панель опций: шаблон + загрузка картинки (компактно, сверху) */
    const bar = el("div", "pt-bar");
    sel = el("select", "pt-select");
    sel.addEventListener("change", () => select(sel.value));
    bar.appendChild(sel);
    fnameEl = el("span", "pt-fname", "");
    bar.appendChild(fnameEl);
    pick = el("input"); pick.type = "file"; pick.accept = "image/*";
    pick.style.display = "none";
    pick.addEventListener("change", () => { if(pick.files[0]) setImage(pick.files[0]); });
    bar.appendChild(pick);
    bar.appendChild(btn("Загрузить картинку", () => pick.click()));
    root.appendChild(bar);
    /* область картинки во всю ширину */
    stage = el("div", "pt-stage");
    layer = el("div", "pt-zones");
    stage.appendChild(layer);
    stage.appendChild(el("div", "pt-empty",
      "Брось картинку стола сюда — или нажми «Загрузить картинку» выше"));
    stage.addEventListener("dragover", e => { e.preventDefault(); stage.classList.add("over"); });
    stage.addEventListener("dragleave", () => stage.classList.remove("over"));
    stage.addEventListener("drop", onDrop);
    root.appendChild(stage);
    const row = el("div", "pt-row");
    row.appendChild(btn("Посчитать", count));
    row.appendChild(el("span", "pt-hint",
      "Зоны редактируются: тяни мышью, за жёлтый маркер — размер. Суб-зоны игрока (голубые) и размер сита общие для всех ситов: потяни маркер любого сита — вырастут все."));
    root.appendChild(row);
    /* JSON-редакторы: слева шаблоны, справа данные */
    const grid = el("div", "pt-grid");
    const L = el("div", "pt-col");
    L.appendChild(el("p", "pt-hint", name ? name + ".template.json — координаты зон (редактируется)" : ""));
    tplEl = el("textarea", "pt-json");
    tplEl.addEventListener("input", onTplEdit);
    L.appendChild(tplEl);
    L.appendChild(btn("Скачать", downloadTpl, true));
    L.appendChild(el("p", "pt-hint", "player.template.json — суб-зоны внутри сита и общий размер сита w/h (редактируется)"));
    plEl = el("textarea", "pt-json");
    plEl.addEventListener("input", onPlEdit);
    L.appendChild(plEl);
    L.appendChild(btn("Скачать", downloadPl, true));
    const R = el("div", "pt-col");
    R.appendChild(el("p", "pt-hint", "Данные, вычитанные со стола"));
    dataEl = el("textarea", "pt-json");
    dataEl.readOnly = true;
    R.appendChild(dataEl);
    R.appendChild(btn("Скачать", downloadData, true));
    grid.appendChild(L); grid.appendChild(R);
    root.appendChild(grid);
  }

  /* ---------- список шаблонов ---------- */
  function refreshNames(){
    TableParserModule.loadTemplates();
    const names = TableParserModule.templateNames();
    sel.innerHTML = "";
    names.forEach(n => { const o = el("option", "", n); o.value = n; sel.appendChild(o); });
    if(names.length){
      if(!name || names.indexOf(name) < 0) name = names[0];
      sel.value = name;
      select(name);
    }
  }

  function select(n){
    name = n;
    fetch("templates/" + encodeURIComponent(n) + ".template.json")
      .then(r => r.ok ? r.text() : Promise.reject())
      .then(txt => { tplEl.value = txt; applyTpl(); })
      .catch(() => {
        const t = TableParserModule.getTemplate(n);
        tplEl.value = t ? JSON.stringify(tplToRaw(t), null, 2) : "{}";
        applyTpl();
      });
    if(!plEl.value && !ptpl){
      fetch("templates/player.template.json")
        .then(r => r.ok ? r.text() : Promise.reject())
        .then(txt => { plEl.value = txt; applyPl(); })
        .catch(() => { plEl.value = DEFAULT_PLAYER; applyPl(); });
    }
  }
  function tplToRaw(t){
    const zones = {};
    Object.keys(t.zones).forEach(k => {
      const c = Object.assign({}, t.zones[k]);
      ["x","y","w","h"].forEach(p => { if(c[p] != null) c[p] = r3(+c[p] || 0); });
      if(!c.w) delete c.w;
      if(!c.h) delete c.h;
      zones[k] = c;
    });
    const out = { name: t.name, seatCount: t.seatCount, zones };
    if(t.w != null) out.w = r3(t.w);
    if(t.h != null) out.h = r3(t.h);
    return out;
  }
  function applyTpl(){
    try{
      const j = JSON.parse(tplEl.value);
      tpl = TableParserModule.uptakeTemplate(name, j);
      tplEl.classList.remove("pt-err");
      drawZones();
    }catch(e){ tplEl.classList.add("pt-err"); }
  }
  function applyPl(){
    try{
      const j = JSON.parse(plEl.value);
      ptpl = TableParserModule.uptakePlayer(j);
      plEl.classList.remove("pt-err");
      drawZones();
    }catch(e){ plEl.classList.add("pt-err"); }
  }
  function onTplEdit(){ clearTimeout(tmr); tmr = setTimeout(applyTpl, 350); }
  function onPlEdit(){ clearTimeout(ptmr); ptmr = setTimeout(applyPl, 350); }
  function syncTplJson(){
    if(tpl && document.activeElement !== tplEl)
      tplEl.value = JSON.stringify(tplToRaw(tpl), null, 2);
  }
  function syncPlJson(){
    if(ptpl && document.activeElement !== plEl)
      plEl.value = JSON.stringify(tplToRaw(ptpl), null, 2);
  }

  /* ---------- картинка ---------- */
  function setImage(file){
    const rd = new FileReader();
    rd.onload = () => {
      if(!img){
        img = new Image();
        img.className = "pt-img"; img.draggable = false;
        img.onload = () => { stage.classList.add("hasimg"); drawZones(); };
        stage.insertBefore(img, stage.firstChild);
      }
      fnameEl.textContent = file.name;
      img.src = rd.result;
    };
    rd.readAsDataURL(file);
  }
  function onDrop(e){
    e.preventDefault(); stage.classList.remove("over");
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if(f && /^image\//.test(f.type)) setImage(f);
  }

  /* ---------- отрисовка зон ---------- */
  function zoneLabel(z){ return z.label || z.key; }
  /* связанный размер сита: из player-шаблона, иначе из первого сита, иначе дефолт */
  function seatSize(){
    if(ptpl && ptpl.w && ptpl.h) return { w: ptpl.w, h: ptpl.h };
    const k = tpl ? Object.keys(tpl.zones).find(k => SEAT_RE.test(k)) : null;
    return k ? { w: tpl.zones[k].w || 0.13, h: tpl.zones[k].h || 0.095 }
             : { w: 0.13, h: 0.095 };
  }
  function drawZones(){
    items = [];
    if(!layer) return;
    layer.innerHTML = "";
    const show = !!img && img.complete && img.naturalWidth > 0;
    layer.style.display = show ? "block" : "none";
    if(!show || !tpl) return;
    const ss = seatSize();
    Object.keys(tpl.zones).forEach(k => {
      const z = tpl.zones[k];
      const n = el("div", "pt-zone" + (k === selKey ? " sel" : ""));
      n.dataset.key = k;
      place(n, SEAT_RE.test(k) ? { x: z.x, y: z.y, w: ss.w, h: ss.h } : z);
      n.appendChild(el("span", "pt-tag", zoneLabel(z)));
      const h = el("span", "pt-handle");
      n.appendChild(h);
      n.addEventListener("mousedown", e => startDrag(e, { z, key: k }, stage, false));
      h.addEventListener("mousedown", e => { e.stopPropagation(); startDrag(e, { z, key: k, resize: true }, stage, true); });
      n.addEventListener("mouseenter", e => showTip(k, null, z, e));
      n.addEventListener("mousemove", moveTip);
      n.addEventListener("mouseleave", hideTip);
      layer.appendChild(n);
      items.push({ z, key: k, nodes: [n] });
      if(SEAT_RE.test(k) && ptpl) drawSubZones(z, k, n);
    });
  }
  function drawSubZones(seatZ, seatKey, seatNode){
    Object.keys(ptpl.zones).forEach(sk => {
      const sz = ptpl.zones[sk];
      const n = el("div", "pt-sub" + ((seatKey + "/" + sk) === selKey ? " sel" : ""));
      n.dataset.key = seatKey + "/" + sk;
      n.style.left = (sz.x * 100) + "%"; n.style.top = (sz.y * 100) + "%";
      n.style.width = (sz.w * 100) + "%"; n.style.height = (sz.h * 100) + "%";
      n.appendChild(el("span", "pt-tag", zoneLabel(sz)));
      const h = el("span", "pt-handle");
      n.appendChild(h);
      n.addEventListener("mousedown", e => startDrag(e, { z: sz, key: seatKey, sub: sk }, seatNode, false));
      h.addEventListener("mousedown", e => { e.stopPropagation(); startDrag(e, { z: sz, key: seatKey, sub: sk, resize: true }, seatNode, true); });
      const seatNum = +seatKey.split(".")[1];
      n.addEventListener("mouseenter", e => showTip(seatKey, sk, sz, e));
      n.addEventListener("mousemove", moveTip);
      n.addEventListener("mouseleave", hideTip);
      seatNode.appendChild(n);
      const it = items.find(i => i.key === seatKey && i.sub === sk);
      if(it) it.nodes.push(n);
      else items.push({ z: sz, key: seatKey, sub: sk, nodes: [n] });
    });
  }
  function place(n, z){
    n.style.left = (z.x * 100) + "%"; n.style.top = (z.y * 100) + "%";
    n.style.width = (z.w * 100) + "%"; n.style.height = (z.h * 100) + "%";
  }

  /* ---------- редактирование зон мышью ---------- */
  function startDrag(e, item, parentNode, resize){
    e.preventDefault(); e.stopPropagation();
    selKey = item.sub ? (item.key + "/" + item.sub) : item.key;
    const found = items.find(it => it.key === item.key &&
                                   (it.sub || null) === (item.sub || null));
    if(found) item.nodes = found.nodes;
    const isSeat = !item.sub && SEAT_RE.test(item.key) && ptpl && ptpl.w && ptpl.h;
    drag = { item, parentNode, resize, sx: e.clientX, sy: e.clientY,
             ox: item.z.x, oy: item.z.y,
             ow: isSeat ? ptpl.w : item.z.w, oh: isSeat ? ptpl.h : item.z.h,
             seat: isSeat };
    markSel();
    document.addEventListener("mousemove", onDragMove);
    document.addEventListener("mouseup", onDragUp);
  }
  function onDragMove(e){
    if(!drag) return;
    const r = drag.parentNode.getBoundingClientRect();
    const dx = (e.clientX - drag.sx) / r.width;
    const dy = (e.clientY - drag.sy) / r.height;
    const z = drag.item.z;
    if(drag.resize && drag.seat){
      /* связанный размер: пишем в player-шаблон, все ситы растут вместе */
      ptpl.w = r3(clamp(drag.ow + dx, .01, 1 - z.x));
      ptpl.h = r3(clamp(drag.oh + dy, .01, 1 - z.y));
      items.forEach(it => {
        if(!it.sub && SEAT_RE.test(it.key))
          it.nodes.forEach(n => { n.style.width = (ptpl.w * 100) + "%";
                                  n.style.height = (ptpl.h * 100) + "%"; });
      });
    }else if(drag.resize && drag.item.sub){
      /* суб-зона общая: тянется во всех ситах сразу */
      z.w = r3(clamp(drag.ow + dx, .01, 1 - z.x));
      z.h = r3(clamp(drag.oh + dy, .01, 1 - z.y));
      items.forEach(it => {
        if(it.sub === drag.item.sub)
          it.nodes.forEach(n => {
            n.style.left = (z.x * 100) + "%"; n.style.top = (z.y * 100) + "%";
            n.style.width = (z.w * 100) + "%"; n.style.height = (z.h * 100) + "%";
          });
      });
    }else if(drag.resize){
      z.w = r3(clamp(drag.ow + dx, .01, 1 - z.x));
      z.h = r3(clamp(drag.oh + dy, .01, 1 - z.y));
      drag.item.nodes.forEach(n => place(n, z));
    }else if(drag.item.sub){
      /* суб-зона общая: двигается во всех ситах сразу */
      z.x = r3(clamp(drag.ox + dx, 0, 1 - z.w));
      z.y = r3(clamp(drag.oy + dy, 0, 1 - z.h));
      items.forEach(it => {
        if(it.sub === drag.item.sub)
          it.nodes.forEach(n => {
            n.style.left = (z.x * 100) + "%"; n.style.top = (z.y * 100) + "%";
            n.style.width = (z.w * 100) + "%"; n.style.height = (z.h * 100) + "%";
          });
      });
    }else if(drag.seat){
      const ss = seatSize();
      z.x = r3(clamp(drag.ox + dx, 0, 1 - ss.w));
      z.y = r3(clamp(drag.oy + dy, 0, 1 - ss.h));
      drag.item.nodes.forEach(n => place(n, { x: z.x, y: z.y, w: ss.w, h: ss.h }));
    }else{
      z.x = r3(clamp(drag.ox + dx, 0, 1 - z.w));
      z.y = r3(clamp(drag.oy + dy, 0, 1 - z.h));
      drag.item.nodes.forEach(n => place(n, z));
    }
    if(drag.item.sub || (drag.resize && drag.seat)) syncPlJson();
    if(!drag.item.sub) syncTplJson();
  }

  function onDragUp(){
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragUp);
    const wasSub = drag && drag.item.sub;
    drag = null;
    if(!wasSub && tpl) syncTplJson();
    if(ptpl) syncPlJson();
  }
  function markSel(){
    const sel = layer.querySelectorAll(".pt-zone,.pt-sub");
    [...sel].forEach(n => n.classList.toggle("sel", n.dataset.key === selKey));
  }

  /* ---------- подсказки: параметр + считанное значение ---------- */
  function showTip(seatKey, subKey, z, e){
    let val = null, nm = zoneLabel(z);
    if(subKey && last && last.players){
      const sn = +seatKey.split(".")[1];
      const p = last.players.find(q => q.seat === sn);
      val = p ? p[subKey] : null;
      nm = "Сит " + sn + " — " + nm;
    }else if(last && last.reading && last.reading.zones){
      val = last.reading.zones[seatKey];
    }
    tip.textContent = nm + " (" + (subKey ? subKey : seatKey) + "): " +
      (val == null ? "не считывалось" : val);
    tip.style.display = "block"; moveTip(e);
  }
  function moveTip(e){
    tip.style.left = (e.clientX + 14) + "px";
    tip.style.top = (e.clientY + 14) + "px";
  }
  function hideTip(){ tip.style.display = "none"; }

  /* ---------- «Посчитать»: чтение ситуации ---------- */
  function count(){
    if(!img || !img.complete || !img.naturalWidth){
      alert("Сначала загрузи картинку стола.");
      return;
    }
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext("2d").drawImage(img, 0, 0);
    last = TableParserModule.debugRead(c, name);
    dataEl.value = JSON.stringify(last, null, 2);
    drawZones();
  }

  function downloadTpl(){
    if(name) download(name + ".template.json", tplEl.value, "application/json");
  }
  function downloadPl(){
    download("player.template.json", plEl.value || DEFAULT_PLAYER, "application/json");
  }
  function downloadData(){
    if(name) download(name + ".table.json", dataEl.value || "{}", "application/json");
  }

  /* страница парсера грузится динамически — подключаемся сами */
  setInterval(() => {
    const n = document.getElementById("tpl-root");
    if(n && n !== root) mount(n);
  }, 400);

  window.ParserTemplateModule = { mount, refreshNames, count };
  return window.ParserTemplateModule;
})();
