/* parser.js — Pokrov: нарезка потока OBS на столы, чтение ситуации за столом,
   отслеживание раздач, передача в анализатор + страница настройки нарезки.
   Конфиг и сессия раздач живут в AppStore — переключение вкладок ничего
   не теряет. Кадры читаются из глобального приёмника obs.js (#obs-stream). */
const ParserModule = (function(){
  const LAYOUTS = { "1x1":[1,1], "2x1":[2,1], "2x2":[2,2], "3x2":[3,2] };
  const STREETS = ["Префлоп","Флоп","Тёрн","Ривер"];
  const BOARD_SIZE = { "Префлоп":0, "Флоп":3, "Тёрн":4, "Ривер":5 };
  const RANKS = ["2","3","4","5","6","7","8","9","T","J","Q","K","A"];
  const SUITS = ["s","h","d","c"];
  const POS = ["BTN","SB","BB","UTG","MP","CO"];

  let contentRoot = null, lastSrc = "", lastRun = 0;
  let pollTimer = null, saveTimer = null, renderTimer = null, tbTimer = null;
  let cfgSig = "", restored = false;
  const tables = new Map();

  const el = id => ((contentRoot || document).querySelector("#" + id)) || document.getElementById(id);

  /* ---------- приём кадров из потока OBS ---------- */
  function streamImg(){
    return (window.ObsModule && ObsModule.getSink()) || document.getElementById("obs-stream");
  }

  function currentConfig(){
    if((AppStore.get("parser.mode") || "auto") === "manual"){
      const manual = AppStore.get("parser.manual") || [];
      if(manual.length) return { mode:"manual", manual };
    }
    const layout = AppStore.get("parser.layout") || "1x1";
    return { mode:"auto", layout, grid: LAYOUTS[layout] || [1,1] };
  }
  function configSig(cfg){
    return cfg.mode === "manual"
      ? "m:" + cfg.manual.map(r => r.x + "," + r.y + "," + r.w + "," + r.h).join(";")
      : "a:" + cfg.layout;
  }

  function startWatch(){
    if(pollTimer) return;
    pollTimer = setInterval(()=>{
      const img = streamImg();
      if(!img || !img.src || img.src === lastSrc) return;
      lastSrc = img.src;
      if(!img.naturalWidth) return;
      /* v16: троттлинг интервала убран — анализ запускается на каждую
         новую картинку потока, задержки между кадром и оверлеем нет */
      const cfg = currentConfig();
      if(configSig(cfg) !== cfgSig){ tables.clear(); cfgSig = configSig(cfg);
        if(window.TableParserModule) TableParserModule.resetAll(); }
      processFrame(img);
    }, 250);
  }

  /* ГЛАВНАЯ ФУНКЦИЯ: изображение из OBS → нарезка → чтение → раздачи */
  function processFrame(img){
    AppStore.set("parser.lastW", img.naturalWidth || 0, true);
    AppStore.set("parser.lastH", img.naturalHeight || 0, true);
    /* v16: конвейер асинхронный — нарезка одна, а чтение и анализ каждого
       стола идут отдельными задачами (setTimeout 0), поток интерфейса
       не блокируется. Как только все столы обработаны — доска
       перерисовывается СРАЗУ, без ожидания таймера отрисовки. */
    const cells = sliceRegions(img, currentConfig());
    let i = 0;
    (function next(){
      if(i >= cells.length){ renderPage(); return; }
      const cell = cells[i++];
      const t = getTable(cell.id);
      t.canvas = cell.canvas;
      t.rect = cell.rect;
      updateHand(t, readTable(t, cell.canvas));
      setTimeout(next, 0);
    })();
  }

  /* ---------- нарезка ---------- */
  function cropToCanvas(img, x, y, w, h){
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.getContext("2d").drawImage(img, x, y, w, h, 0, 0, w, h);
    return cv;
  }
  function sliceRegions(img, cfg){
    const W = img.naturalWidth, H = img.naturalHeight, out = [];
    if(cfg.mode === "manual"){
      cfg.manual.forEach((r, i)=> out.push({
        id: "t" + (i + 1),
        rect: { x:r.x, y:r.y, w:r.w, h:r.h },
        canvas: cropToCanvas(img,
          Math.round(r.x*W), Math.round(r.y*H),
          Math.max(1, Math.round(r.w*W)), Math.max(1, Math.round(r.h*H)))
      }));
    } else {
      const cw = Math.floor(W/cfg.grid[0]), ch = Math.floor(H/cfg.grid[1]);
      for(let r = 0; r < cfg.grid[1]; r++)
        for(let c = 0; c < cfg.grid[0]; c++)
          out.push({ id: "t" + (r*cfg.grid[0] + c + 1),
                     rect: { x:c/cfg.grid[0], y:r/cfg.grid[1],
                             w:1/cfg.grid[0], h:1/cfg.grid[1] },
                     canvas: cropToCanvas(img, c*cw, r*ch, cw, ch) });
    }
    return out;
  }

  /* ---------- чтение ситуации (ЗАГЛУШКА РАСПОЗНАВАНИЯ) ----------
     Настоящая вычитка карт/стеков/позиций с пикселей требует шаблонов
     под конкретный рум. Пока — детерминированный симулятор: раздача
     стабильна внутри себя, улицы идут по счётчику чтений.
     ТОЧКА ЗАМЕНЫ: readTable(t, canvas) -> Snapshot:
     { dealId, street, board, hero:{position,cards,stack},
       villains:[{seat,position,stack}], pot, handStrength }        */
  function mulberry32(a){
    return function(){
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let x = Math.imul(a ^ a >>> 15, 1 | a);
      x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x;
      return ((x ^ x >>> 14) >>> 0) / 4294967296;
    };
  }
  function hashString(s){
    let h = 2166136261;
    for(let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function dealLayout(t){
    if(t.simCache && t.simCache.deal === t.simDeal) return t.simCache;
    const rng = mulberry32((t.seed + t.simDeal * 2654435761) | 0);
    const deck = [...Array(52).keys()];
    for(let i = 51; i > 0; i--){
      const j = Math.floor(rng()*(i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const name = i => RANKS[Math.floor(i/4)] + SUITS[i%4];
    t.simCache = {
      deal: t.simDeal,
      hero: [name(deck[0]), name(deck[1])],
      board: [name(deck[2]), name(deck[3]), name(deck[4]), name(deck[5]), name(deck[6])],
      handStrength: 0.2 + rng()*0.75
    };
    return t.simCache;
  }
  /* v6: режим стола на текущую раздачу (симулятор; точка замены —
     настоящий парсер). fold ~15% (карт нет — белый оверлей),
     wait ~30% (карты активны, но ход не наш — прозрачный оверлей),
     иначе наш ход: таймбанк 8–25 секунд. */
  function newSimCycle(t){
    const r = (t.seed + t.simDeal * 40503) % 100;
    if(r < 15) t.simMode = "fold";
    else if(r < 45) t.simMode = "wait";
    else {
      t.simMode = "act";
      t.simBank = 8 + ((t.seed * 7 + t.simDeal * 13) % 18);
      t.simDeadline = Date.now() + t.simBank * 1000;
    }
  }
  function readTable(t, canvas){
    /* v9: режим «пиксели» — чтение ситуации целиком отдано
       TableParserModule (js/table_parser.js); при его отказе
       остаётся симулятор. Переключение: parser.tp.source */
    if((AppStore.get("parser.tp.source") || "sim") === "pixels" &&
       window.TableParserModule){
      const res = TableParserModule.process(t, canvas);
      if(res){ t.readCount++; return res; }
    }
    t.readCount++;
    if(t.readCount > 1 && t.readCount % 10 === 0){
      t.simStreet = (t.simStreet + 1) % 4;
      if(t.simStreet === 0){ t.simDeal++; newSimCycle(t); }
    }
    if(t.simMode === undefined) newSimCycle(t);
    /* v6: истёк таймбанк — авто-фолд до конца раздачи */
    if(t.simMode === "act" && Date.now() > t.simDeadline) t.simMode = "fold";
    const lay = dealLayout(t);
    const street = STREETS[t.simStreet];
    const board = lay.board.slice(0, BOARD_SIZE[street]);
    const nPlayers = 2 + (t.seed % 4);
    const pot = [30, 90, 180, 300][t.simStreet];
    const heroPosIdx = (t.seed + t.simDeal) % POS.length;
    const villains = [];
    for(let i = 1; i < nPlayers; i++){
      villains.push({ seat: i + 1, position: POS[(heroPosIdx + i) % POS.length],
                      stack: Math.max(40, 200 - Math.round(pot*0.5) + i*15) });
    }
    return {
      ts: Date.now(), dealId: t.simDeal, street, board, villains, pot,
      hero: { position: POS[heroPosIdx], cards: lay.hero.slice(),
              stack: Math.max(40, 200 - Math.round(pot*0.4)) },
      handStrength: lay.handStrength,
      source: "stub"
    };
  }

  /* ---------- отслеживание раздач ---------- */
  function getTable(id){
    if(!tables.has(id)){
      tables.set(id, { id, seed: hashString(id), readCount:0, simStreet:0,
                       simDeal:0, simCache:null, hand:null, hands:[], canvas:null });
    }
    return tables.get(id);
  }
  function signature(snap){
    return JSON.stringify([snap.dealId, snap.hero.cards, snap.board]);
  }
  function snapshotToState(t, snap){
    return {
      tableId: t.id, dealId: snap.dealId, street: snap.street,
      board: snap.board.slice(), pot: snap.pot,
      hero: { position: snap.hero.position, cards: snap.hero.cards.slice(),
              stack: snap.hero.stack, handStrength: snap.handStrength },
      villains: snap.villains.map(v=>({ seat:v.seat, position:v.position,
                                        stack:v.stack, cards:null })),
      source: snap.source
    };
  }
  function newHand(t, snap, sig){
    return { id: t.id + "#разд." + snap.dealId, sig, startedAt: Date.now(),
             state: snapshotToState(t, snap), history: [], analysis: null };
  }
  function mergeState(t, hand, snap){
    const st = hand.state;
    if(st.street !== snap.street){
      hand.history.push({ street: st.street, board: st.board.slice(), pot: st.pot });
    }
    st.street = snap.street;
    st.board = snap.board.slice();
    st.pot = snap.pot;
    st.hero.stack = snap.hero.stack;
    st.hero.handStrength = snap.handStrength;
    st.villains = snap.villains.map(v=>({ seat:v.seat, position:v.position,
                                          stack:v.stack, cards:null }));
  }
  function updateHand(t, snap){
    const sig = signature(snap);
    if(!t.hand){
      t.hand = newHand(t, snap, sig);
    } else if(sig !== t.hand.sig){
      /* карты изменились → раздача завершена, начинаем новую */
      t.hand.finishedAt = Date.now();
      t.hands.unshift(t.hand);
      if(t.hands.length > 10) t.hands.pop();
      t.hand = newHand(t, snap, sig);
    } else {
      mergeState(t, t.hand, snap);
    }
    t.hand.updatedAt = Date.now();
    /* v6: пуш больше не отдельный тип — концептуально рейз (жёлтый),
       отличает только подпись «Пуш» (в центре оверлея — push) */
    const an = AnalyzerModule.analyze(t.hand.state);
    if(an && an.options)
      an.options = an.options.map(o => o.type === "allin"
        ? Object.assign({}, o, { type:"raise", action:"Пуш" }) : o);
    t.hand.analysis = an;
  }

  /* ---------- сессия в AppStore (без canvas — он не сериализуется) ---------- */
  function persistSession(){
    const plain = {};
    for(const [id, t] of tables){
      plain[id] = {
        readCount: t.readCount, simStreet: t.simStreet, simDeal: t.simDeal,
        simMode: t.simMode || "wait", simBank: t.simBank || null,
        simDeadline: t.simDeadline || null,
        hand: t.hand ? JSON.parse(JSON.stringify(t.hand)) : null,
        hands: t.hands.slice(0, 5).map(h=>JSON.parse(JSON.stringify(h)))
      };
    }
    AppStore.set("parser.tables", plain, true);
    AppStore.save();
  }
  function restoreSession(){
    const plain = AppStore.get("parser.tables");
    if(!plain) return;
    for(const id in plain){
      const p = plain[id], t = getTable(id);
      t.readCount = p.readCount || 0;
      t.simStreet = p.simStreet || 0;
      t.simDeal = p.simDeal || 0;
      t.simMode = p.simMode || "wait";
      if(p.simBank) t.simBank = p.simBank;
      if(p.simDeadline) t.simDeadline = p.simDeadline;
      if(p.hand) t.hand = JSON.parse(JSON.stringify(p.hand));
      t.hands = (p.hands || []).map(h=>JSON.parse(JSON.stringify(h)));
    }
    if(tables.size) cfgSig = configSig(currentConfig());
  }

  /* ---------- страница анализа ---------- */
  /* v14: панель «Слежение включено», кнопка и связанный код убраны —
     приём кадров идёт всегда, управлять потоком можно на странице OBS. */
  /* v6: цвета оверлея решений: синий — фолд, зелёный — колл,
     жёлтый — рейз. Пуш отдельным цветом убран: концептуально это рейз,
     отличает только подпись (в центре оверлея — push вместо сайзинга). */
  const OVR_COLORS = {
    allin:"rgba(240,190,50,0.34)",
    fold:"rgba(41,116,255,0.30)",
    call:"rgba(76,175,80,0.30)",
    raise:"rgba(240,190,50,0.34)"
  };
  /* v6: цвет рамки стола — по предпочтительному действию (макс. вес) */
  const OVR_BORDER = {
    allin:"#f0be32", fold:"#2979ff", call:"#4caf50", raise:"#f0be32"
  };
  /* v7: цвет текста основного действия в оверлее (режим best):
     сайзинг рейза и подпись push — жёлтый (v8: возврат жёлтого, красный плохо читался) */
  const OVR_TEXT = {
    allin:"#ffd66b", fold:"#7db3ff", call:"#7bd97f", raise:"#ffd66b"
  };
  /* v6: цвета полос шкалы решения (режим best) — плотные, без прозрачности */
  const OVR_SCALE = {
    allin:"#f0be32", fold:"#2979ff", call:"#4caf50", raise:"#f0be32"
  };

  /* v6/v7: таймбанк — секунды на принятие решения. Заполняется в readTable
     (точка замены: настоящий парсер будет читать его из кадра OBS).
     Поведение оверлея при пустом таймбанке (v7, уточнено):
       карт нет (фолд)       -> полная белая заливка;
       карты есть (ожидание) -> полупрозрачная белая заливка, шкала весов
                                поверх — действие по умолчанию;
       кадра ещё нет         -> прозрачный.
     Есть число -> оверлей в обычной логике + бейдж отсчёта справа сверху. */
  function tbState(t){
    if(!t) return { num:false, folded:false, waiting:false };
    if(t.simMode === "act")
      return { num:true, folded:false, waiting:false,
               left: Math.max(0, (t.simDeadline - Date.now()) / 1000) };
    return { num:false,
             folded: t.simMode === "fold",
             waiting: t.simMode === "wait" };
  }
  function lerpColor(a, b, k){
    const pa = [1,3,5].map(i=>parseInt(a.substr(i,2),16));
    const pb = [1,3,5].map(i=>parseInt(b.substr(i,2),16));
    const c = pa.map((v,i)=>Math.round(v + (pb[i]-v)*k));
    return "rgb(" + c.join(",") + ")";
  }
  /* v6: цвет отсчёта — градиент зелёный (>10с) -> жёлтый (5с) -> красный (3с) */
  function timeColor(sec){
    if(sec > 10) return "#4caf50";
    if(sec > 5)  return lerpColor("#4caf50", "#f0be32", (10 - sec) / 5);
    return lerpColor("#f0be32", "#e05555",
                     Math.max(0, Math.min(1, (5 - sec) / 2)));
  }
  /* v6: тикер таймбанка — обновляет бейджи каждые 250 мс между кадрами,
     поэтому цифры тикают плавно, а мигание включается до перерисовки */
  function tickTimers(){
    for(const t of tables.values()){
      const b = t.tbBadge;
      if(!b || !b.isConnected){ t.tbBadge = null; continue; }
      const tb = tbState(t);
      if(!tb.num){ t.tbBadge = null; continue; }
      b.textContent = Math.ceil(tb.left);
      b.style.background = timeColor(tb.left);
      b.classList.toggle("an-timer-low", tb.left < 5);
    }
  }

  /* v18: оверлей стола поверх исходного кадра. Создаётся у КАЖДОГО стола
     всегда. Полосы вертикальные, порядок всегда слева направо — пас, колл,
     рейз (с пушем); ширина по весу, цвет по типу решения. Рамка одна на
     весь стол, её цвет — по предпочтительному действию.
     v6: режимы таймбанка — пустой с активными картами: прозрачный;
     пустой без карт (фолд): полная белая заливка; с числом: обычная
     отрисовка + бейдж отсчёта справа сверху (градиент, мигание < 5с).
     В режиме best в центре: сайзинг рейза цифрами, у пуша — слово push. */
  function buildOverlay(t){
    const ovr = document.createElement("div");
    ovr.className = "ovr";
    const tb = tbState(t);
    const an = t.hand && t.hand.analysis;
    /* порядок полос всегда слева направо — пас, колл, рейз (с пушем) */
    const ORDER = { fold:0, call:1, raise:2, allin:3 };
    const ord = o => (o.type in ORDER) ? ORDER[o.type] : 9;
    const opts = (an && an.options && an.options.length)
      ? an.options.slice().sort((a,b)=>ord(a)-ord(b))
      : [];
    let best = null;
    if(opts.length)
      best = opts.reduce((m,o)=>((o.weight||0)>(m.weight||0)?o:m), opts[0]);
    const mode = ovrMode();
    const isBest = (mode === "best");
    if(!tb.num){
      /* v7: таймбанк пуст.
         Фолд (карт нет) — полная белая заливка;
         Ожидание (карты есть) — полупрозрачная белая заливка, шкала весов
           рисуется поверх: это действие по умолчанию;
         Кадра ещё нет — прозрачный. */
      if(tb.folded){
        const f = document.createElement("div");
        f.className = "ovr-folded";
        ovr.appendChild(f);
      } else if(tb.waiting){
        const wf = document.createElement("div");
        wf.className = "ovr-wait";
        ovr.appendChild(wf);
        if(opts.length)
          ovr.style.borderColor = OVR_BORDER[best.type] || "#ffffff";
        const host = document.createElement("div");
        host.className = isBest ? "ovr-panel" : "ovr-bands";
        ovr.appendChild(host);
        let offset = 0;
        for(const o of opts){
          const wt = Math.max(2, o.weight || 0);
          const band = document.createElement("div");
          band.className = "ovr-band";
          band.style.left = offset + "%";
          band.style.width = wt + "%";
          const pal = isBest ? OVR_SCALE : OVR_COLORS;
          band.style.background = pal[o.type] || pal.call;
          host.appendChild(band);
          offset += wt;
        }
        /* В режиме ожидания сайзинга и подписи действия нет — только шкала */
      }
    } else {
      if(opts.length)
        ovr.style.borderColor = OVR_BORDER[best.type] || "#ffffff";
      const host = document.createElement("div");
      host.className = isBest ? "ovr-panel" : "ovr-bands";
      if(opts.length && isBest){
        const fill = document.createElement("div");
        fill.className = "ovr-best";
        fill.style.background = OVR_COLORS[best.type] || OVR_COLORS.call;
        ovr.appendChild(fill);
      }
      ovr.appendChild(host);
      let offset = 0;
      for(const o of opts){
        const w = Math.max(2, o.weight || 0);
        const band = document.createElement("div");
        band.className = "ovr-band";
        band.style.left = offset + "%";
        band.style.width = w + "%";
        /* в шкале решения полосы яркие (OVR_SCALE), в bands — полупрозрачные */
        const pal = isBest ? OVR_SCALE : OVR_COLORS;
        band.style.background = pal[o.type] || pal.call;
        host.appendChild(band);
        offset += w;
      }
      if(isBest && best && best.type === "raise"){
        const label = document.createElement("div");
        label.className = "ovr-label";
        /* v6: пуш — рейз с подписью push вместо сайзинга */
        label.textContent = best.action === "Пуш"
          ? "push" : (best.sizePct || 0) + "%";
        label.style.color = OVR_TEXT[best.type] || "#ffffff";
        ovr.appendChild(label);
      }
      /* v6: бейдж таймера справа сверху — только когда таймбанк заполнен */
      const badge = document.createElement("div");
      badge.className = "an-timer" + (tb.left < 5 ? " an-timer-low" : "");
      badge.textContent = Math.ceil(tb.left);
      badge.style.background = timeColor(tb.left);
      ovr.appendChild(badge);
      t.tbBadge = badge; /* тикер обновляет между кадрами */
    }
    const tag = document.createElement("div");
    tag.className = "an-tag";
    tag.textContent = "Стол " + t.id.slice(1) + (t.hand
      ? " · " + t.hand.state.street : " · ожидание");
    ovr.appendChild(tag);
    return ovr;
  }

  /* v16: режим отображения оверлея — bands (полосы) или best (рекомендация) */
  function ovrMode(){
    return AppStore.get("analyzer.ovrMode") || "bands";
  }

  /* === Pokrov v4 (база v3): отрисовка оверлеев на canvas — для fallback-PiP
     (классический видео-PiP в render.js). Повторяет геометрию DOM-оверлеев.
     v6: добавлены режимы таймбанка (прозрачный при активных картах, белая
     заливка в фолде) и бейдж отсчёта справа сверху с тем же градиентом
     и миганием меньше 5 секунд. */
  function drawOverlaysOn(ctx, W, H){
    const ORDER = { fold:0, call:1, raise:2, allin:3 };
    const ord = o => (o.type in ORDER) ? ORDER[o.type] : 9;
    ctx.save();
    for(const t of tables.values()){
      if(!t.rect) continue;
      const x = t.rect.x*W, y = t.rect.y*H, w = t.rect.w*W, h = t.rect.h*H;
      const tb = tbState(t);
      const an = t.hand && t.hand.analysis;
      const opts = (an && an.options && an.options.length)
        ? an.options.slice().sort((a,b)=>ord(a)-ord(b)) : [];
      let best = null;
      if(opts.length)
        best = opts.reduce((m,o)=>((o.weight||0)>(m.weight||0)?o:m), opts[0]);
      const isBest = (ovrMode() === "best");
      if(!tb.num){
        /* v7: таймбанк пуст. Фолд — полная белая заливка; ожидание
           (карты есть) — полупрозрачная белая заливка, шкала весов поверх —
           действие по умолчанию; кадра ещё нет — прозрачный. */
        if(tb.folded){
          ctx.fillStyle = "rgba(255,255,255,0.92)";
          ctx.fillRect(x, y, w, h);
        } else if(tb.waiting && opts.length){
          ctx.fillStyle = "rgba(255,255,255,0.18)";
          ctx.fillRect(x, y, w, h);
          ctx.lineWidth = 2;
          ctx.strokeStyle = OVR_BORDER[best.type] || "#ffffff";
          ctx.strokeRect(x+1, y+1, w-2, h-2);
          if(isBest){
            /* шкала решения справа внизу — та же, без заливки и сайзинга */
            const pw = w*0.30, ph = h*0.15;
            const px = x + w - pw - 2, py = y + h - ph - 2;
            ctx.fillStyle = "#0f1520";
            ctx.fillRect(px, py, pw, ph);
            ctx.strokeStyle = "rgba(255,255,255,.6)"; ctx.lineWidth = 1;
            ctx.strokeRect(px+0.5, py+0.5, pw-1, ph-1);
            let off = 0;
            for(const o of opts){
              const bw = Math.max(2, o.weight||0) / 100 * pw;
              const seg = Math.min(bw, pw - off);
              if(seg <= 0) break;
              ctx.fillStyle = OVR_SCALE[o.type] || OVR_SCALE.call;
              ctx.fillRect(px + off, py, seg, ph);
              off += bw;
            }
          } else {
            /* bands: вертикальные полосы поверх полупрозрачной заливки */
            let off = 0;
            for(const o of opts){
              const bw = Math.max(2, o.weight||0) / 100 * w;
              const seg = Math.min(bw, w - off);
              if(seg <= 0) break;
              ctx.fillStyle = OVR_COLORS[o.type] || OVR_COLORS.call;
              ctx.fillRect(x + off, y, seg, h);
              off += bw;
            }
          }
        }
      } else {
        if(opts.length){
          ctx.lineWidth = 2;
          ctx.strokeStyle = OVR_BORDER[best.type] || "#ffffff";
          ctx.strokeRect(x+1, y+1, w-2, h-2);
        }
        if(isBest && best){
          /* заливка стола цветом предпочтительного действия */
          ctx.fillStyle = OVR_COLORS[best.type] || OVR_COLORS.call;
          ctx.fillRect(x, y, w, h);
          /* в центре — сайзинг рейза цифрами, у пуша — слово push */
          if(best.type === "raise"){
            ctx.font = "700 " + Math.max(14, Math.round(h*0.28)) + "px sans-serif";
            ctx.textAlign = "center"; ctx.textBaseline = "middle";
            ctx.fillStyle = OVR_TEXT[best.type] || "#ffffff";
            ctx.shadowColor = "rgba(0,0,0,.85)"; ctx.shadowBlur = 4;
            ctx.fillText(best.action === "Пуш" ? "push"
              : (best.sizePct || 0) + "%", x + w/2, y + h/2);
            ctx.shadowBlur = 0;
          }
          /* шкала решения справа внизу: 30% x 15% */
          const pw = w*0.30, ph = h*0.15;
          const px = x + w - pw - 2, py = y + h - ph - 2;
          ctx.fillStyle = "#0f1520";
          ctx.fillRect(px, py, pw, ph);
          ctx.strokeStyle = "rgba(255,255,255,.6)"; ctx.lineWidth = 1;
          ctx.strokeRect(px+0.5, py+0.5, pw-1, ph-1);
          let off = 0;
          for(const o of opts){
            const bw = Math.max(2, o.weight||0) / 100 * pw;
            const seg = Math.min(bw, pw - off);
            if(seg <= 0) break;
            ctx.fillStyle = OVR_SCALE[o.type] || OVR_SCALE.call;
            ctx.fillRect(px + off, py, seg, ph);
            off += bw;
          }
        } else if(!isBest && opts.length){
          /* bands: вертикальные полосы слева направо на всю высоту ячейки */
          let off = 0;
          for(const o of opts){
            const bw = Math.max(2, o.weight||0) / 100 * w;
            const seg = Math.min(bw, w - off);
            if(seg <= 0) break;
            ctx.fillStyle = OVR_COLORS[o.type] || OVR_COLORS.call;
            ctx.fillRect(x + off, y, seg, h);
            off += bw;
          }
        }
        /* v6: бейдж отсчёта справа сверху — градиент и мигание < 5 сек */
        const txt = String(Math.ceil(tb.left));
        ctx.font = "700 14px sans-serif";
        const twB = ctx.measureText(txt).width;
        const bwB = Math.max(30, twB + 12), bhB = 20;
        const bx = x + w - bwB - 6, by = y + 6;
        ctx.globalAlpha = tb.left < 5
          ? 0.55 + 0.45 * Math.abs(Math.sin(Date.now() / 200)) : 1;
        ctx.fillStyle = timeColor(tb.left);
        ctx.fillRect(bx, by, bwB, bhB);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = "rgba(255,255,255,.5)"; ctx.lineWidth = 1;
        ctx.strokeRect(bx+0.5, by+0.5, bwB-1, bhB-1);
        ctx.fillStyle = "#0b0e14";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(txt, bx + bwB/2, by + bhB/2 + 1);
      }
      /* подпись стола — левый верхний угол (как .an-tag) */
      ctx.font = "11px sans-serif";
      ctx.textAlign = "left"; ctx.textBaseline = "top";
      const label = "Стол " + t.id.slice(1) +
        (t.hand ? " · " + t.hand.state.street : " · ожидание");
      const twL = ctx.measureText(label).width;
      ctx.fillStyle = "rgba(0,0,0,.62)";
      ctx.fillRect(x, y, twL + 12, 18);
      ctx.fillStyle = "#dbe4f0";
      ctx.fillText(label, x + 6, y + 3);
    }
    ctx.restore();
  }

/* Полный снимок объекта tables для JSON-блока (canvas не сериализуется) */
  function tablesSnapshot(){
    const out = [];
    for(const t of tables.values()){
      out.push({
        id: t.id, seed: t.seed, readCount: t.readCount,
        simStreet: t.simStreet, simDeal: t.simDeal,
        rect: t.rect || null, hasFrame: !!t.canvas,
        hand: t.hand || null, hands: t.hands.slice()
      });
    }
    return out;
  }

  /* JSON-блок живёт в DOM постоянно: разворот не сбрасывается, на тактах
     обновляется только текст. Внутри — весь объект tables. */
  let jsonBlock = null;
  function ensureJsonBlock(host){
    if(jsonBlock && jsonBlock.det && jsonBlock.det.isConnected) return jsonBlock;
    const det = document.createElement("details");
    const sum = document.createElement("summary");
    sum.textContent = "Состояние всех столов (JSON)";
    const pre = document.createElement("pre");
    pre.className = "json";
    det.appendChild(sum);
    det.appendChild(pre);
    host.appendChild(det);
    jsonBlock = { det, sum, pre };
    return jsonBlock;
  }
  function updateJson(){
    if(!jsonBlock || !jsonBlock.pre || !jsonBlock.pre.isConnected) return;
    const snap = tablesSnapshot();
    jsonBlock.sum.textContent = "Состояние всех столов (JSON) — столов: " + snap.length;
    jsonBlock.pre.textContent = JSON.stringify(snap, null, 2);
  }

  /* === Pokrov v2 (база v1): разворот сцены на всё окно ===
     Иконки живут на самой сцене справа сверху: «Развернуть» видна только
     при наведении курсора на зону изображения, в развёрнутом виде её
     сменяет «Свернуть» (тоже по наведению). Возврат также по Esc.
     Состояние хранится в переменной модуля и применяется при каждом
     построении сцены — перерисовка его не теряет. */
  let fsOn = false;
  const FS_ICON_OPEN =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  const FS_ICON_CLOSE =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
  function setFs(on){
    fsOn = !!on;
    const st = document.querySelector(".an-stage");
    if(st) st.classList.toggle("an-expanded", fsOn);
    document.body.classList.toggle("an-fs-lock", fsOn);
  }
  function fsButtons(stage){
    const mk = (cls, icon, title)=>{
      const b = document.createElement("button");
      b.className = "an-fs-btn " + cls;
      b.title = title;
      b.setAttribute("aria-label", title);
      b.innerHTML = icon;
      return b;
    };
    const open = mk("an-fs-open", FS_ICON_OPEN, "Развернуть на всё окно");
    const close = mk("an-fs-close", FS_ICON_CLOSE, "Свернуть");
    open.onclick = ()=> setFs(true);
    close.onclick = ()=> setFs(false);
    stage.appendChild(open);
    stage.appendChild(close);
  }

  /* === Pokrov v3 (база v2): кнопка «Картинка в картинке» — рядом
     с «Развернуть», вторая иконка справа сверху сцены. Переносит сцену
     с оверлеями в отдельное окно Document Picture-in-Picture (render.js).
     В браузерах без API кнопка неактивна, подсказка поясняет требование. */
  const PIP_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="12" y="12" width="7" height="6" rx="1" fill="currentColor" stroke="none"/></svg>';
  function pipButton(stage){
    const b = document.createElement("button");
    b.className = "an-fs-btn an-pip-btn";
    b.innerHTML = PIP_ICON;
    /* v4: RenderModule берём через window — const-модуль не создаёт
       window-свойство сам (в v3 из-за этого кнопка была неактивна всегда).
       Кнопка активна, если доступен хоть один путь PiP (Document PiP или
       классический видео-PiP через canvas). */
    const rm = window.RenderModule;
    if(rm && rm.supported()){
      b.title = "Картинка в картинке";
      b.setAttribute("aria-label", "Картинка в картинке");
      b.onclick = ()=> rm.toggle(stage);
    } else {
      b.disabled = true;
      b.title = "Картинка в картинке (не поддерживается этим браузером)";
    }
    stage.appendChild(b);
  }

    /* v18: страница анализа — исходный кадр потока на сцене, оверлеи столов
     поверх него в процентах сцены, ровно по настроенным областям нарезки.
     Сцена повторяет пропорции кадра (aspect-ratio по реальному разрешению),
     поэтому области совпадают с положением столов на исходнике. */
  function renderPage(){
    const host = el("pa-tables");
    if(!host) return;
    const jb = ensureJsonBlock(host);
    const src = streamImg();
    const cfg = currentConfig();
    const regions = [];
    if(cfg.mode === "manual"){
      cfg.manual.forEach((r, i)=> regions.push({
        id: "t" + (i + 1), rect: { x:r.x, y:r.y, w:r.w, h:r.h } }));
    } else {
      const [cols, rows] = cfg.grid;
      for(let r = 0; r < rows; r++)
        for(let c = 0; c < cols; c++)
          regions.push({ id: "t" + (r*cols + c + 1),
                         rect: { x:c/cols, y:r/rows, w:1/cols, h:1/rows } });
    }
    const lw = AppStore.get("parser.lastW") || 0;
    const lh = AppStore.get("parser.lastH") || 0;
    let stage = host.querySelector(".an-stage");
    if(!stage){
      stage = document.createElement("div");
      stage.className = "an-stage";
      const img = document.createElement("img");
      img.className = "an-src";
      img.alt = "Кадр потока OBS";
      const wait = document.createElement("div");
      wait.className = "an-wait";
      wait.textContent = "ожидание кадра";
      const layer = document.createElement("div");
      layer.className = "an-layer";
      stage.appendChild(img);
      stage.appendChild(wait);
      stage.appendChild(layer);
      host.insertBefore(stage, jb.det);
      /* v2: иконки разворота живут на самой сцене */
      fsButtons(stage);
      if(fsOn) stage.classList.add("an-expanded");
      /* v3: вторая кнопка — перенос сцены в окно PiP */
      pipButton(stage);
      /* v3: если окно PiP открыто — сцена сразу уезжает в него */
      if(window.RenderModule && RenderModule.active) RenderModule.adopt(stage);
    }
    const img = stage.querySelector(".an-src");
    if(src && src.src && img && img.src !== src.src) img.src = src.src;
    stage.classList.toggle("waiting", !(src && src.src && src.naturalWidth));
    if(lw && lh) stage.style.aspectRatio = lw + " / " + lh;
    if(lw && lh) stage.style.setProperty("--an-ar", lw / lh);
    const layer = stage.querySelector(".an-layer");
    layer.innerHTML = "";
    for(const rg of regions){
      const t = tables.get(rg.id);
      const ovr = buildOverlay(t || { id: rg.id });
      ovr.style.left = (rg.rect.x * 100) + "%";
      ovr.style.top = (rg.rect.y * 100) + "%";
      ovr.style.width = (rg.rect.w * 100) + "%";
      ovr.style.height = (rg.rect.h * 100) + "%";
      layer.appendChild(ovr);
    }
    updateJson();
  }

/* ---------- инициализация ---------- */
  function init(root){
    contentRoot = root || document;
    startWatch(); /* приёмник слушается всегда, с любой вкладки */
    if(!restored){ restored = true; restoreSession(); }
    /* v14: панель слежения на странице анализа убрана — раскладка и интервал
       настраиваются на странице «Настройка парсера», слежение всегда активно */
    document.body.classList.remove("an-fs-lock"); /* v2: уход со страницы снимает разворот */
    if(!el("pa-tables")) return; /* не страница анализа — достаточно слушания */
    if(saveTimer) clearInterval(saveTimer);
    saveTimer = setInterval(persistSession, 3000);
    /* v16: селектор режима оверлея прибит вправо у заголовка */
    const ovrSel = el("pa-ovr-mode");
    if(ovrSel){
      ovrSel.value = AppStore.get("analyzer.ovrMode") || "bands";
      ovrSel.onchange = ()=>{ AppStore.set("analyzer.ovrMode", ovrSel.value); renderPage(); };
    }
    /* v2: Esc сворачивает развёрнутую сцену (свойство, не слушатель —
       повторная инициализация не дублирует обработчик) */
    document.onkeydown = (e)=>{ if(e.key === "Escape" && fsOn) setFs(false); };
    /* v6: тикер таймбанка — отсчёт каждые 250 мс между кадрами */
    if(tbTimer) clearInterval(tbTimer);
    tbTimer = setInterval(tickTimers, 250);
    if(renderTimer) clearInterval(renderTimer);
    renderTimer = setInterval(renderPage, 800); /* fallback — актуальный рендер приходит из processFrame */
    renderPage();
  }

  return { init, processFrame, streamImg, getTables: ()=>tables, LAYOUTS, drawOverlaysOn };
})();

/* ---------- страница настройки нарезки ---------- */
const ParserSetupModule = (function(){
  let contentRoot = null, viewTimer = null, drag = null, editIdx = -1;
  const el = id => ((contentRoot || document).querySelector("#" + id)) || document.getElementById(id);

  function init(root){
    contentRoot = root || document;
    if(!el("ps-stream")) return;
    const mode = el("ps-mode"), lay = el("ps-layout");
    mode.value = AppStore.get("parser.mode") || "auto";
    lay.value = AppStore.get("parser.layout") || "1x1";
    syncModeUI();
    mode.onchange = ()=>{ AppStore.set("parser.mode", mode.value); syncModeUI(); editIdx = -1; hint(); };
    lay.onchange = ()=> AppStore.set("parser.layout", lay.value);
    el("ps-clear").onclick = ()=>{ AppStore.set("parser.manual", []); editIdx = -1; };
    bindOverlay();
    bindRegionButtons(); /* v14 */
    hint();
    if(viewTimer) clearInterval(viewTimer);
    viewTimer = setInterval(view, 300);
    view();
  }

  function syncModeUI(){
    const manual = el("ps-mode").value === "manual";
    el("ps-layout").disabled = manual;
    el("ps-clear").disabled = !manual;
  }

  function view(){
    const img = el("ps-stream"), src = ParserModule.streamImg();
    if(img && src && src.src && img.src !== src.src) img.src = src.src;
    const s = el("ps-status");
    if(s){
      const n = AppStore.get("stream.frameCount") || 0;
      s.textContent = n ? "Поток активен · кадров: " + n
                        : "Поток не активен — включите Старт на странице OBS";
      s.className = "status " + (n ? "on" : "off");
    }
    drawOverlay();
  }

  function bindOverlay(){
    const ov = el("ps-overlay");
    /* курсор задаёт #ps-overlay в css */
    ov.addEventListener("mousedown", e=>{
      if((AppStore.get("parser.mode") || "auto") !== "manual") return;
      if(e.target.closest(".region-btn")) return; /* v14: кнопка не начинает растяжку */
      const r = ov.getBoundingClientRect();
      drag = { x0:(e.clientX - r.left)/r.width, y0:(e.clientY - r.top)/r.height, x1:null, y1:null };
      e.preventDefault();
    });
    window.addEventListener("mousemove", e=>{
      if(!drag) return;
      const r = ov.getBoundingClientRect();
      drag.x1 = Math.min(1, Math.max(0, (e.clientX - r.left)/r.width));
      drag.y1 = Math.min(1, Math.max(0, (e.clientY - r.top)/r.height));
      drawOverlay();
    });
    window.addEventListener("mouseup", ()=>{
      if(!drag) return;
      if(drag.x1 !== null){
        const x = Math.min(drag.x0, drag.x1), y = Math.min(drag.y0, drag.y1);
        const w = Math.abs(drag.x1 - drag.x0), h = Math.abs(drag.y1 - drag.y0);
        if(w > 0.02 && h > 0.02){
          const list = (AppStore.get("parser.manual") || []).slice();
          /* v14: выбрана область для правки — заменяем её, иначе добавляем */
          if(editIdx >= 0 && editIdx < list.length) list[editIdx] = { x, y, w, h };
          else list.push({ x, y, w, h });
          AppStore.set("parser.manual", list);
          editIdx = -1;
        }
      }
      drag = null;
      drawOverlay();
    });
  }

  /* v14: правка и удаление областей по отдельности */
  function hint(){
    const h = el("ps-hint");
    if(!h) return;
    const manual = (AppStore.get("parser.mode") || "auto") === "manual";
    h.textContent = editIdx >= 0
      ? "Стол " + (editIdx + 1) + " — растяните новую область поверх превью, она заменит выбранную. Esc или повторный клик по «Изменить» — отмена."
      : manual
        ? "Растяните мышью область нового стола. У каждой области есть «Изменить» и «Удалить»."
        : "Включите режим «Вручную», чтобы рисовать области мышью.";
  }
  function bindRegionButtons(){
    const ov = el("ps-overlay");
    ov.addEventListener("click", e=>{
      const btn = e.target.closest(".region-btn");
      if(!btn) return;
      const idx = +btn.dataset.idx;
      if(btn.dataset.act === "del"){
        const list = (AppStore.get("parser.manual") || []).slice();
        list.splice(idx, 1);
        AppStore.set("parser.manual", list);
        if(editIdx === idx) editIdx = -1;
      } else {
        editIdx = editIdx === idx ? -1 : idx;
      }
      hint();
      drawOverlay();
    });
    window.addEventListener("keydown", e=>{
      if(e.key === "Escape" && editIdx >= 0){ editIdx = -1; hint(); drawOverlay(); }
    });
  }

  function drawOverlay(){
    const ov = el("ps-overlay");
    if(!ov) return;
    ov.innerHTML = "";
    const box = (left, top, width, height, inner, editing)=>{
      const d = document.createElement("div");
      d.className = "region-box" + (editing ? " editing" : "");
      d.style.left = left*100 + "%"; d.style.top = top*100 + "%";
      d.style.width = width*100 + "%"; d.style.height = height*100 + "%";
      if(inner) d.innerHTML = inner;
      ov.appendChild(d);
    };
    const label = text =>
      '<div class="region-tag">' + text + "</div>";
    const tablesMap = ParserModule.getTables();
    const stateOf = n => {
      const t = tablesMap.get("t" + n);
      return t && t.hand ? " · " + t.hand.state.street + " · банк " + t.hand.state.pot : "";
    };

    if((AppStore.get("parser.mode") || "auto") === "manual"){
      (AppStore.get("parser.manual") || []).forEach((r, i)=>{
        const btns = '<span class="region-btns">' +
          '<button type="button" class="region-btn" data-act="edit" data-idx="' + i + '">Изменить</button>' +
          '<button type="button" class="region-btn" data-act="del" data-idx="' + i + '">Удалить</button>' +
          "</span>";
        box(r.x, r.y, r.w, r.h,
          label("Стол " + (i + 1) + (editIdx === i ? " — замена" : "") + stateOf(i + 1)) + btns,
          editIdx === i);
      });
      if(drag && drag.x1 !== null)
        box(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
            Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0), "");
    } else {
      const [cols, rows] = ParserModule.LAYOUTS[AppStore.get("parser.layout") || "1x1"] || [1,1];
      let n = 0;
      for(let r = 0; r < rows; r++)
        for(let c = 0; c < cols; c++){
          n++;
          box(c/cols, r/rows, 1/cols, 1/rows, label("Стол " + n + stateOf(n)));
        }
    }
  }

  return { init };
})();
