/* table_parser.js — Pokrov v15: чтение ситуации за столом по шаблонам.
   Управляет объектами столов: для каждой области захвата определяет тип
   стола, подбирает шаблон templates/{имя}.template.json, читает ситуацию
   по зонам шаблона и хранит её в объекте стола. Жизненный цикл раздачи:
   старт -> обновление по тактам -> конец -> архив (AppStore "parser.history").
   Ситы в шаблоне нумеруются ПО ЧАСОВОЙ СТРЕЛКЕ начиная с героя (сит 1 —
   нижний центр). Области игроков раскрыты суб-зонами из отдельного шаблона
   templates/player.template.json: координаты суб-зон относительные внутри
   сита, а размер самого сита (поля w/h) общий для всех ситов. В zones
   шаблона стола у ситов хранится только позиция (x, y). Ставка и фишка
   дилера читаются зонами bet.N / dealer.N основного шаблона.
   Текст из зон читает общая функция readText() — бэкенд подключается
   через setTextReader(fn) (OCR). Отладка чтения — страница парсера,
   js/parser_template.js -> TableParserModule.debugRead(canvas, имя). */
const TableParserModule = (function(){
  "use strict";

  const HIST_KEY = "parser.history";
  const HIST_MAX = 100;

  /* ================= Шаблоны столов ================= */
  const templates = {};   /* имя -> {name, seatCount, zones} */
  const tplStatus = {};   /* имя -> "load" | "ok" | "fail" */
  let playerTpl = null;
  let dirLoaded = false;

  /* округление всех координат до 3 знаков */
  function r3(v){ return Math.round(v * 1000) / 1000; }

  function templateNames(){
    return AppStore.get("parser.tp.templates") || ["Rush", "FT"];
  }
  function countSeats(zones){
    return Object.keys(zones).filter(k => /^seats\./.test(k)).length;
  }
  function normalizeTpl(j, fallbackName){
    const zones = {};
    Object.keys(j.zones || {}).forEach(k => {
      const s = j.zones[k];
      zones[k] = { key: k, label: s.label || k,
                   x: r3(+s.x || 0), y: r3(+s.y || 0),
                   w: r3(+s.w || 0), h: r3(+s.h || 0) };
    });
    return { name: j.name || fallbackName,
             seatCount: j.seatCount || countSeats(zones) || 5, zones };
  }
  function uptakeTemplate(name, j){
    if(!j || !j.zones) return null;
    const tpl = normalizeTpl(j, name);
    templates[name] = tpl;
    tplStatus[name] = "ok";
    return tpl;
  }
  function uptakePlayer(j){
    if(!j || !j.zones) return null;
    playerTpl = normalizeTpl(j, "player");
    if(j.w) playerTpl.w = r3(+j.w);
    if(j.h) playerTpl.h = r3(+j.h);
    return playerTpl;
  }
  function fetchTpl(n){
    if(templates[n] || tplStatus[n]) return;
    tplStatus[n] = "load";
    try{
      fetch("templates/" + encodeURIComponent(n) + ".template.json")
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(j => uptakeTemplate(n, j))
        .catch(() => { tplStatus[n] = "fail"; });
    }catch(e){ tplStatus[n] = "fail"; }
  }
  function loadFromList(list){
    AppStore.set("parser.tp.templates", list);
    list.forEach(fetchTpl);
  }
  function loadTemplates(){
    if(dirLoaded) return;
    dirLoaded = true;
    try{
      fetch("templates/player.template.json")
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(j => uptakePlayer(j))
        .catch(() => {});
      fetch("templates/index.json")
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(j => loadFromList(Array.isArray(j) && j.length ? j : templateNames()))
        .catch(() => loadFromList(templateNames()));
    }catch(e){ loadFromList(templateNames()); }
  }
  function getTemplate(n){ return templates[n] || null; }
  function getPlayerTemplate(){ return playerTpl; }
  function templateState(){ return Object.assign({}, tplStatus); }

  /* ================= Объекты столов ================= */
  const tables = {};   /* id области захвата -> объект стола */

  function tableId(t){
    return (t && t.id != null) ? t.id : (t && t.name) || "area0";
  }
  function ensureTable(t){
    const id = tableId(t);
    if(!tables[id]) tables[id] = {
      id, template: null, hand: null, seq: 0,
      stableEmpty: 0, lastGood: null
    };
    return tables[id];
  }
  function getTables(){ return tables; }

  /* ================= Пиксельные примитивы ================= */
  function ctxOf(canvas){
    return canvas.getContext("2d", { willReadFrequently: true });
  }
  function regionStats(ctx, r){
    const d = ctx.getImageData(r.x, r.y, r.w, r.h).data;
    let sum = 0, sum2 = 0, bright = 0;
    const n = r.w * r.h;
    for(let i = 0; i < n; i++){
      const v = (d[i*4] + d[i*4+1] + d[i*4+2]) / 3;
      sum += v; sum2 += v*v;
      if(v > 190) bright++;
    }
    const avg = sum / n;
    return { avg, std: Math.sqrt(Math.max(0, sum2/n - avg*avg)),
             brightFrac: bright / n };
  }
  /* колонки ярких пикселей -> отдельные карты-прямоугольники */
  function cardRects(ctx, r){
    const d = ctx.getImageData(r.x, r.y, r.w, r.h).data;
    const cols = [];
    for(let x = 0; x < r.w; x++){
      let bright = 0;
      for(let y = 0; y < r.h; y++){
        const i = (y*r.w + x)*4;
        const v = (d[i] + d[i+1] + d[i+2]) / 3;
        if(v > 175 && Math.abs(d[i]-d[i+1]) < 40 &&
           Math.abs(d[i+1]-d[i+2]) < 40) bright++;
      }
      cols.push(bright / r.h > 0.35);
    }
    const rects = [];
    let x0 = -1;
    const minRun = Math.max(4, Math.round(r.w * 0.03));
    for(let x = 0; x <= cols.length; x++){
      const on = x < cols.length && cols[x];
      if(on && x0 < 0) x0 = x;
      if(!on && x0 >= 0){
        if(x - x0 >= minRun) rects.push({ x: r.x + x0, y: r.y, w: x - x0, h: r.h });
        x0 = -1;
      }
    }
    return rects.slice(0, 5);
  }
  function countCards(ctx, r){
    return cardRects(ctx, r).length;
  }
  function seatOccupied(ctx, r){
    const s = regionStats(ctx, r);
    return s.std > 18 || s.brightFrac > 0.12;
  }
  /* насыщенный цвет — фишка дилера / цветные метки */
  function colorPresence(ctx, r){
    const d = ctx.getImageData(r.x, r.y, r.w, r.h).data;
    let sat = 0;
    const n = r.w * r.h;
    for(let i = 0; i < n; i++){
      const R = d[i*4], G = d[i*4+1], B = d[i*4+2];
      const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      if(mx - mn > 60 && mx > 90) sat++;
    }
    return sat / n > 0.04;
  }
  /* светлые карты в суб-зоне */
  function brightPresence(ctx, r){
    const s = regionStats(ctx, r);
    return s.brightFrac > 0.20 && s.std > 12;
  }
  function zoneBox(z, W, H){
    return { x: Math.round(z.x*W), y: Math.round(z.y*H),
             w: Math.max(1, Math.round(z.w*W)),
             h: Math.max(1, Math.round(z.h*H)) };
  }
  /* суб-зона игрока: координаты относительные внутри области сита */
  function subBox(z, seat){
    return { x: Math.round(seat.x + z.x*seat.w),
             y: Math.round(seat.y + z.y*seat.h),
             w: Math.max(1, Math.round(z.w*seat.w)),
             h: Math.max(1, Math.round(z.h*seat.h)) };
  }

  /* ============ Общее чтение текста из области (OCR-хук) ============ */
  /* Бэкенд подключается через setTextReader(fn): fn(canvas, box) -> строка.
     Без бэкенда возвращает null — зоны ждут калибровки чтения текста. */
  let textReader = null;
  function setTextReader(fn){
    textReader = (typeof fn === "function") ? fn : null;
  }
  function readText(canvas, box){
    if(!textReader) return null;
    try{
      const s = textReader(canvas, box);
      return (s == null) ? null : String(s).trim();
    }catch(e){ return null; }
  }

  /* ============ Чтение карт: борд и карты игрока ============ */
  function readCard(canvas, r){
    const ctx = ctxOf(canvas);
    const d = ctx.getImageData(r.x, r.y, r.w, r.h).data;
    let red = 0, black = 0;
    const n = r.w * r.h;
    for(let i = 0; i < n; i++){
      const R = d[i*4], G = d[i*4+1], B = d[i*4+2];
      if(R > 140 && R - G > 50 && R - B > 50) red++;
      else if(R < 90 && G < 90 && B < 90) black++;
    }
    const suit = (red > black && red/n > 0.04) ? "red" :
                 (black/n > 0.04 ? "black" : null);
    const top = { x: r.x, y: r.y, w: r.w,
                  h: Math.max(1, Math.round(r.h * 0.6)) };
    return { rank: readText(canvas, top), suit };
  }
  function readBoardCards(canvas, box){
    const rects = cardRects(ctxOf(canvas), box);
    return { count: rects.length,
             cards: rects.map(rc => readCard(canvas, rc)) };
  }

  /* ============ Чтение области игрока (экземпляр сита) ============ */
  function readPlayerZone(canvas, seat, ptpl){
    const out = { nick: null, stack: null, vpip: null,
                  status: null, hasCards: false, cards: [], dealer: false };
    if(!ptpl) return out;
    const z = ptpl.zones;
    const T = k => z[k] ? readText(canvas, subBox(z[k], seat)) : null;
    out.nick = T("nick"); out.stack = T("stack");
    out.vpip = T("vpip");
    /* status вычисляется в коде позже — из шаблона не читается */
    if(z.cards){
      const cb = subBox(z.cards, seat);
      out.hasCards = brightPresence(ctxOf(canvas), cb);
      if(out.hasCards)
        out.cards = cardRects(ctxOf(canvas), cb).slice(0, 2)
                       .map(rc => readCard(canvas, rc));
    }
    return out;
  }

  /* ================= Чтение ситуации по шаблону ================= */
  function seatNum(k){
    const m = /^seats\.(\d+)$/.exec(k);
    return m ? +m[1] : 999;
  }
  function readByTemplate(canvas, tpl){
    const W = canvas.width, H = canvas.height;
    const ctx = ctxOf(canvas);
    const z = tpl.zones;
    const out = { ts: Date.now(), template: tpl.name, seatCount: tpl.seatCount,
                  zones: {}, stage: null, blinds: null, blindsUp: null,
                  pot: null, actions: null,
                  board: { count: 0, cards: [] }, players: [] };
    const T = k => {
      const v = z[k] ? readText(canvas, zoneBox(z[k], W, H)) : null;
      out.zones[k] = v;
      return v;
    };
    out.stage = T("stage");
    out.blinds = T("blinds");
    out.blindsUp = T("blindsUp");
    out.pot = T("pot");
    out.actions = T("actions");
    if(z.board){
      out.board = readBoardCards(canvas, zoneBox(z.board, W, H));
      out.zones.board = out.board.count + " карт(ы)";
    }
    const pw = playerTpl && playerTpl.w ? playerTpl.w : null;
    const ph = playerTpl && playerTpl.h ? playerTpl.h : null;
    Object.keys(z).filter(k => /^seats\.\d+$/.test(k))
      .sort((a, b) => seatNum(a) - seatNum(b))
      .forEach(k => {
        const n = seatNum(k);
        /* позиция сита — из шаблона стола, размер — общий из player-шаблона;
           fallback: w/h из seats.N (старые шаблоны), затем дефолт */
        const sb = zoneBox({ x: z[k].x, y: z[k].y,
                             w: pw || z[k].w || 0.13, h: ph || z[k].h || 0.095 },
                           W, H);
        const occ = seatOccupied(ctx, sb);
        const p = Object.assign({ seat: n, occupied: occ, dealer: false, bet: null },
                                occ ? readPlayerZone(canvas, sb, playerTpl) : {});
        if(z["dealer." + n])
          p.dealer = colorPresence(ctx, zoneBox(z["dealer." + n], W, H));
        if(z["bet." + n])
          p.bet = readText(canvas, zoneBox(z["bet." + n], W, H));
        out.players.push(p);
        out.zones[k] = occ ? "занят" : "пуст";
      });
    return out;
  }

  /* ============ Позиции: нумерация по часовой от героя ============ */
  const POS_LABELS = { 5: ["BTN", "SB", "BB", "MP", "CO"],
                       9: ["BTN", "SB", "BB", "UTG", "MP", "MP2", "LJ", "HJ", "CO"] };
  function orderOf(seat, d, n){ return ((seat - d) % n + n) % n; }
  /* positions[i] соответствует players[i]; дилер — по фишке */
  function seatPositions(seatCount, players){
    const n = seatCount || players.length;
    const dp = players.find(p => p.dealer);
    const labels = POS_LABELS[n] || null;
    return players.map(p => {
      if(!dp) return { position: null, orderIdx: null, isDealer: !!p.dealer };
      const o = orderOf(p.seat, dp.seat, n);
      const position = labels ? labels[o] :
        (o === 0 ? "BTN" : o === 1 ? "SB" : o === 2 ? "BB" : null);
      return { position, orderIdx: o, isDealer: !!p.dealer };
    });
  }
  /* действует после героя => «позади»; иначе «впереди» */
  function behindAhead(positions, heroIdx){
    const hp = positions[heroIdx];
    const oh = hp ? hp.orderIdx : null;
    if(oh == null) return positions.map(() => ({ behind: null, ahead: null }));
    return positions.map(pos => {
      if(!pos || pos.orderIdx == null) return { behind: null, ahead: null };
      const o = pos.orderIdx;
      const after = (o > oh) || (o === 0 && oh !== 0);
      return { behind: after, ahead: !after && o !== oh };
    });
  }

  /* ============ Определение типа стола и выбор шаблона ============ */
  function scoreTemplate(canvas, tpl){
    const r = readByTemplate(canvas, tpl);
    const occ = r.players.filter(p => p.occupied).length;
    let score = 0;
    if(r.players[0] && r.players[0].hasCards) score += 2;
    if(r.board.count > 0 && r.board.count <= 5 && r.board.count !== 2) score += 2;
    if(occ > 0 && occ <= tpl.seatCount) score += 1;
    if(occ === tpl.seatCount) score += 1;
    return score;
  }
  function pickTemplate(s, canvas){
    const fixed = (AppStore.get("parser.tp.templateFor") || {})[s.id];
    if(fixed && templates[fixed]){ s.template = fixed; return s.template; }
    if(s.template && templates[s.template]) return s.template;
    let best = null, bestScore = -1;
    Object.keys(templates).forEach(n => {
      const sc = scoreTemplate(canvas, templates[n]);
      if(sc > bestScore){ bestScore = sc; best = n; }
    });
    if(best && bestScore >= 2){ s.template = best; return s.template; }
    return null;
  }

  /* ================= Жизненный цикл раздачи ================= */
  function validate(snap){
    if(snap.board.count < 0 || snap.board.count === 2) return false;
    if(snap.players.filter(p => p.occupied).length < 1) return false;
    return true;
  }
  function streetOf(n){
    return ({ 0:"Префлоп", 3:"Флоп", 4:"Тёрн", 5:"Ривер" })[n] || null;
  }
  function startHand(s, snap){
    s.seq++;
    return { id: s.seq, startedAt: snap.ts,
             street: streetOf(snap.board.count) || "Префлоп",
             stage: snap.stage, blinds: snap.blinds,
             board: new Array(snap.board.count).fill(null),
             actions: [{ ts: snap.ts, event: "start",
                         stage: snap.stage, blinds: snap.blinds }],
             players: snap.players.map(p => Object.assign({ seat: p.seat },
                               p.occupied ? { status: p.status || "play" } : {})) };
  }
  function updateHand(s, snap){
    const street = streetOf(snap.board.count);
    if(street && street !== s.hand.street){
      s.hand.street = street;
      s.hand.actions.push({ ts: snap.ts, event: "street", street });
    }
    if(snap.board.count > 0) s.hand.board = snap.board.cards;
    s.hand.actions.push({ ts: snap.ts, street: s.hand.street,
                          stage: snap.stage, pot: snap.pot,
                          actions: snap.actions });
    if(s.hand.actions.length > 500) s.hand.actions.splice(0, 250);
  }
  function archiveHand(s){
    if(!s.hand) return;
    const hist = AppStore.get(HIST_KEY) || [];
    hist.push({ table: s.id, endedAt: Date.now(), hand: s.hand });
    while(hist.length > HIST_MAX) hist.shift();
    AppStore.set(HIST_KEY, hist, true);
    s.hand = null;
  }

  /* ---------- сборка объекта чтения (форма симулятора) ---------- */
  function buildReading(s, snap, tpl){
    const heroIdx = 0;   /* герой — сит 1 */
    const positions = seatPositions(tpl.seatCount, snap.players);
    const flags = behindAhead(positions, heroIdx);
    const heroP = snap.players[0] || {};
    const villains = [];
    snap.players.forEach((p, i) => {
      if(i === heroIdx || !p.occupied) return;
      villains.push({ seat: p.seat, nick: p.nick || null,
                      position: positions[i].position,
                      stack: p.stack || null, bet: p.bet || null,
                      status: p.status || null,
                      hasCards: !!p.hasCards, cards: p.cards || [],
                      isDealer: !!p.dealer, vpip: p.vpip || null,
                      behind: flags[i].behind, ahead: flags[i].ahead });
    });
    const heroCards = heroP.hasCards
      ? (heroP.cards && heroP.cards.length ? heroP.cards : ["?x", "?y"]) : [];
    return {
      ts: snap.ts, dealId: "tp" + s.seq,
      street: s.hand ? s.hand.street : (streetOf(snap.board.count) || "Префлоп"),
      board: snap.board.cards.length ? snap.board.cards
                                      : new Array(snap.board.count).fill(null),
      villains,
      pot: snap.pot,
      hero: { position: positions[heroIdx] ? positions[heroIdx].position : null,
              cards: heroCards, stack: heroP.stack || null },
      handStrength: null,
      source: "pixels",
      template: snap.template,
      tp: { template: snap.template, boardCount: snap.board.count,
            occupied: snap.players.filter(p => p.occupied).length,
            stage: snap.stage, blinds: snap.blinds, blindsUp: snap.blindsUp,
            actions: snap.actions, players: snap.players }
    };
  }

  /* v12: выкладка последних чтений — источник подсказок и диагностики */
  function exposeReadout(r, snap){
    window.TableParserModule.readout = {
      ts: r.ts, template: r.template,
      stage: snap.stage, blinds: snap.blinds, blindsUp: snap.blindsUp,
      pot: snap.pot, actions: snap.actions,
      board: snap.board.count + " карт(ы)",
      seats: "занято " + snap.players.filter(p => p.occupied).length,
      players: snap.players
    };
  }

  /* ================= Оркестратор ================= */
  function waitingFrame(){
    return { ts: Date.now(), dealId: null, street: null, board: [], villains: [],
             pot: null, hero: { position: null, cards: [], stack: null },
             handStrength: null, source: "pixels", waiting: true };
  }
  function process(t, canvas){
    loadTemplates();
    if(!canvas || !canvas.width) return ensureTable(t).lastGood;
    const s = ensureTable(t);
    const tplName = pickTemplate(s, canvas);
    if(!tplName) return waitingFrame();
    const tpl = templates[tplName];
    const snap = readByTemplate(canvas, tpl);
    /* пустой стол (нет борда и карт героя) — не трогаем раздачу:
       копим подтверждение конца (2 такта подряд) и архивируем */
    const empty = snap.board.count === 0 &&
                  !(snap.players[0] && snap.players[0].hasCards);
    if(empty){
      s.stableEmpty++;
      if(s.hand && s.stableEmpty >= 2) archiveHand(s);
      if(s.lastGood){ s.lastGood.ts = Date.now(); return s.lastGood; }
      return waitingFrame();
    }
    s.stableEmpty = 0;
    if(!validate(snap)){
      if(s.lastGood) s.lastGood.ts = Date.now();
      return s.lastGood;
    }
    if(!s.hand) s.hand = startHand(s, snap);
    else updateHand(s, snap);
    const reading = buildReading(s, snap, tpl);
    exposeReadout(reading, snap);
    s.lastGood = reading;
    return reading;
  }

  /* ================= Отладка (страница парсера) ================= */
  function debugRead(canvas, tplName){
    const tpl = templates[tplName];
    if(!tpl) return { error: "шаблон не загружен: " + tplName };
    const snap = readByTemplate(canvas, tpl);
    const positions = seatPositions(tpl.seatCount, snap.players);
    const flags = behindAhead(positions, 0);   /* герой — сит 1 */
    return { template: tplName, seatCount: tpl.seatCount,
             playerTemplate: playerTpl ? { w: playerTpl.w || null,
                                            h: playerTpl.h || null } : null,
             valid: validate(snap), ts: snap.ts,
             stage: snap.stage, blinds: snap.blinds, blindsUp: snap.blindsUp,
             pot: snap.pot, actions: snap.actions,
             board: snap.board, reading: snap,
             players: snap.players.map((p, i) =>
               Object.assign({}, p, positions[i], flags[i])) };
  }

  /* ================= Служебное ================= */
  function resetAll(){
    Object.keys(tables).forEach(k => delete tables[k]);
    window.TableParserModule.readout = null;
  }
  function diag(t){
    const s = t ? tables[tableId(t)] : null;
    return { tables: Object.keys(tables), tplStatus: templateState(),
             playerTemplate: !!playerTpl,
             textReader: !!textReader,
             table: s ? { id: s.id, template: s.template, seq: s.seq,
                          hand: s.hand } : null,
             readout: window.TableParserModule.readout };
  }

  window.TableParserModule = {
    readout: null,
    process, resetAll, diag, streetOf, validate, debugRead,
    loadTemplates, templateNames,
    uptakeTemplate, uptakePlayer, getTemplate, getPlayerTemplate,
    templateState, getTables, setTextReader,
    seatPositions, behindAhead
  };
  loadTemplates();
  return window.TableParserModule;
})();
