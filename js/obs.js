/* obs.js — Pokrov: obs-websocket v5, живой просмотр и глобальный поток кадров.
   Кадры всегда пишутся в скрытый img#obs-stream вне страниц — поток живёт
   при переключении вкладок. Настройки кешируются в модуле + localStorage. */
const ObsModule = (function(){
  let socket = null, pollTimer = null, rpcId = 1, currentScene = null;
  let frameCount = 0, failStreak = 0, inFlight = false, polling = false;
  let wasPolling = false, reconnectLeft = 0, manualClose = false;
  let contentRoot = null, sink = null;
  const pending = new Map();
  const K = "pokrov.obs.";
  const el = id => ((contentRoot || document).querySelector("#" + id)) || document.getElementById(id);
  const opts = { url:"ws://localhost:4455", pass:"", source:"", width:0, quality:70, interval:200 };
  const FIELD = { url:"obs-url", pass:"obs-pass", source:"obs-source",
                  width:"obs-width", quality:"obs-quality", interval:"obs-interval" };

  const CLOSE_REASONS = { 4000:"неизвестная причина", 4002:"неверный пароль",
    4004:"неверное значение поля данных", 4005:"неподдерживаемая версия rpc",
    4006:"ошибка OBS-конвейера", 4007:"слишком много одновременных сессий",
    4009:"сессия не авторизована", 4010:"ошибка обработки запроса",
    4011:"неизвестный тип запроса", 4012:"неподдерживаемое поле запроса",
    4013:"отсутствует обязательное поле запроса", 4014:"слишком много запросов",
    4015:"таймаут запроса", 4016:"операция невозможна в текущем состоянии",
    4017:"невозможно выполнить" };

  function setStatus(text, ok){
    const s = el("obs-status");
    if(!s) return;
    s.textContent = text;
    s.className = "status " + (ok ? "on" : "off");
  }

  /* Скрытый приёмник кадров: вне страниц, создаётся сам */
  function ensureSink(){
    if(sink && document.body.contains(sink)) return sink;
    sink = document.getElementById("obs-stream");
    if(!sink){
      sink = document.createElement("img");
      sink.id = "obs-stream";
      sink.style.cssText =
        "position:absolute;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;";
      document.body.appendChild(sink);
    }
    return sink;
  }

  /* Настройки: с открытой страницы OBS, иначе — из localStorage */
  function readOpts(){
    for(const k in FIELD){
      const f = el(FIELD[k]);
      if(f && f.value !== ""){
        opts[k] = f.value;
        localStorage.setItem(K + FIELD[k], f.value);
      } else {
        const v = localStorage.getItem(K + FIELD[k]);
        if(v !== null && v !== "") opts[k] = v;
      }
    }
    opts.width = parseInt(opts.width, 10) || 0;
    opts.quality = Math.min(100, Math.max(10, parseInt(opts.quality, 10) || 70));
    opts.interval = Math.max(50, parseInt(opts.interval, 10) || 200);
    return opts;
  }

  async function authString(password, salt, challenge){
    const enc = new TextEncoder();
    const s1 = await crypto.subtle.digest("SHA-256", enc.encode(password + salt));
    const secret = btoa(String.fromCharCode.apply(null, new Uint8Array(s1)));
    const s2 = await crypto.subtle.digest("SHA-256", enc.encode(secret + challenge));
    return btoa(String.fromCharCode.apply(null, new Uint8Array(s2)));
  }

  function connect(){
    manualClose = false;
    if(socket) return;
    readOpts();
    let url = opts.url || "ws://localhost:4455";
    if(!(url.startsWith("ws://") || url.startsWith("wss://"))) url = "ws://" + url;
    setStatus("Подключение…");
    try{ socket = new WebSocket(url); }
    catch(e){ setStatus("Неверный адрес: " + e.message, false); socket = null; return; }

    socket.onopen = ()=> setStatus("Ожидание приветствия OBS…");
    socket.onclose = ev => {
      const why = CLOSE_REASONS[ev.code] || ev.reason || "";
      const known = ev.code >= 4000 && ev.code <= 4018;
      socket = null;
      stopPoll();
      if(manualClose) return;
      if(reconnectLeft > 0){
        reconnectLeft--;
        setStatus("Разрыв соединения" + (why ? " (" + why + ")" : "") + " · переподключение…", false);
        console.log("[Pokrov] Соединение закрыто, код", ev.code, why);
        setTimeout(connect, 2000);
      } else {
        setStatus("Не подключено" + (known ? " (" + ev.code + (why ? " — " + why : "") + ")" : ""), false);
        console.log("[Pokrov] Соединение закрыто, код", ev.code, why);
      }
    };
    socket.onerror = ()=> setStatus("Ошибка соединения", false);

    socket.onmessage = async ev=>{
      let msg;
      try{ msg = JSON.parse(ev.data); } catch(e){ return; }
      if(msg.op === 0){
        const auth = msg.d && msg.d.authentication;
        const identify = { op:1, d:{ rpcVersion:1 } };
        if(auth){
          try{ identify.d.authentication = await authString(opts.pass || "", auth.salt, auth.challenge); }
          catch(e){ setStatus("Ошибка авторизации: нет crypto.subtle (нужен localhost)", false); }
        }
        socket.send(JSON.stringify(identify));
      } else if(msg.op === 2){
        reconnectLeft = 5;
        currentScene = null;
        setStatus("Подключено", true);
        if(wasPolling) startPoll();
      } else if(msg.op === 7 && msg.d && pending.has(msg.d.requestId)){
        const res = pending.get(msg.d.requestId);
        pending.delete(msg.d.requestId);
        res(msg.d); /* данные — в d.responseData, статус — в d.requestStatus */
      } else if(msg.op === 5 && msg.d && msg.d.eventType === "CurrentProgramSceneChanged"){
        currentScene = null;
      }
    };
  }

  function disconnect(){
    manualClose = true;
    reconnectLeft = 0;
    if(socket){ socket.onclose = null; socket.close(); }
    socket = null; stopPoll(); currentScene = null;
    frameCount = 0; failStreak = 0; wasPolling = false;
    setStatus("Не подключено", false);
  }

  function call(requestType, requestData = {}){
    return new Promise((resolve, reject)=>{
      if(!socket || socket.readyState !== 1) return reject(new Error("Нет соединения"));
      const id = "r" + (rpcId++);
      pending.set(id, resolve);
      socket.send(JSON.stringify({ op:6, d:{ requestType, requestId:id, requestData } }));
      setTimeout(()=>{ if(pending.has(id)){ pending.delete(id); reject(new Error("Таймаут запроса")); } }, 5000);
    });
  }

  function obsError(d, fallbackText){
    const st = d && d.requestStatus;
    const parts = [];
    if(st){
      if(st.code) parts.push("код " + st.code);
      if(st.comment) parts.push(st.comment);
    }
    return "OBS: " + (parts.length ? parts.join(" — ") : fallbackText);
  }

  async function resolveSourceName(){
    const manual = (opts.source || "").trim();
    if(manual) return manual;
    if(currentScene) return currentScene;
    let d = null;
    try{ d = await call("GetCurrentProgramScene"); }catch(e){ d = null; }
    let name = d && d.responseData && d.responseData.currentProgramSceneName;
    if(!name){
      try{ d = await call("GetSceneList"); }catch(e){ d = null; }
      const ld = (d && d.responseData) || {};
      name = ld.currentProgramSceneName ||
             (ld.scenes && ld.scenes.length ? ld.scenes[0].sceneName : null);
    }
    if(!name) throw new Error(obsError(d, "сцена не определена — создайте сцену в OBS"));
    currentScene = name;
    return name;
  }

  async function grabFrame(){
    const source = await resolveSourceName();
    const req = { sourceName: source, imageFormat: "jpeg", imageCompressionQuality: opts.quality };
    if(opts.width > 0) req.imageWidth = opts.width;
    const d = await call("GetSourceScreenshot", req);
    const data = d && d.responseData;
    if(!data || !data.imageData) throw new Error(obsError(d, "кадр не получен"));
    return data.imageData;
  }

  async function tick(){
    if(!socket || socket.readyState !== 1 || !polling) return;
    if(inFlight){ schedule(); return; }
    inFlight = true;
    try{
      const img = await grabFrame();
      ensureSink().src = img; /* глобальный приёмник — на любой вкладке */
      const visible = el("obs-video-frame");
      if(visible){ visible.src = img; visible.classList.add("show"); }
      frameCount++; failStreak = 0;
      if(window.AppStore) AppStore.set("stream.frameCount", frameCount, true);
      setStatus("Подключено · кадров: " + frameCount, true);
    }catch(e){
      failStreak++;
      console.log("[Pokrov] GetSourceScreenshot:", e.message);
      if(failStreak >= 3) setStatus(e.message, false);
    }finally{
      inFlight = false;
      schedule();
    }
  }

  function schedule(){
    if(!polling || !socket || socket.readyState !== 1) return;
    pollTimer = setTimeout(tick, opts.interval);
  }

  function startPoll(){
    if(!socket){ setStatus("Сначала подключитесь к OBS", false); return; }
    if(polling) return;
    readOpts();
    frameCount = 0; failStreak = 0;
    polling = true; wasPolling = true;
    setStatus("Старт потока…");
    const b1 = el("obs-start"), b2 = el("obs-stop");
    if(b1) b1.disabled = true;
    if(b2) b2.disabled = false;
    tick();
  }

  function stopPoll(){
    polling = false; wasPolling = false;
    if(pollTimer){ clearTimeout(pollTimer); pollTimer = null; }
    const b1 = el("obs-start"), b2 = el("obs-stop");
    if(b1) b1.disabled = false;
    if(b2) b2.disabled = true;
  }

  function init(root){
    contentRoot = root || document;
    ensureSink();
    if(!el("obs-url")) return; /* не на странице OBS — только приёмник */
    if(!el("obs-url").value) el("obs-url").value = "ws://localhost:4455";
    el("obs-connect").onclick = connect;
    el("obs-disconnect").onclick = disconnect;
    el("obs-start").onclick = startPoll;
    el("obs-stop").onclick = stopPoll;
    el("obs-stop").disabled = true;
  }

  return { init, getSink: ()=>ensureSink(), getOpts: ()=>opts,
           isConnected: ()=>!!socket && socket.readyState === 1 };
})();