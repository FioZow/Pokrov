/* render.js — Pokrov v5: кнопка «Картинка в картинке» — живая трансляция
   ВСЕЙ страницы в окно PiP (вариант «через видеопоток»).
   По клику захватываем саму вкладку (getDisplayMedia, preferCurrentTab —
   в выборе источника текущая вкладка предвыбрана), поток отдаём скрытому
   <video> и открываем классическое окно «картинка в картинке».
   Захват заставляет браузер непрерывно рендерить вкладку даже когда она
   в фоне, поэтому в плеере живёт вся страница — кадры OBS, оверлеи,
   шкалы, JSON — и перерисовывается в реальном времени. В v4 резервный
   canvas-путь рисовал кадр по таймеру: в фоновой вкладке браузер душирует
   таймеры, оттого картинка замирала — захват страницы эту проблему снимает.
   Если захват недоступен (нет getDisplayMedia или выбор отменён) —
   работает резервный путь v4: рисование кадра и оверлеев на скрытом canvas.
   О свернутии браузера: программно свернуть окно браузера нельзя —
   браузеры это запрещают по соображениям безопасности. Делаем максимум
   доступного: после открытия плеера окно теряет фокус (window.blur()),
   а окно PiP всегда остаётся поверх всех окон. */
const RenderModule = (function(){
  let vEl = null, vStream = null;                  /* активный плеер */
  let cTimer = null, cCanvas = null, cCtx = null,
      cStream = null;                              /* резервный canvas-путь */

  const videoPiP   = () => !!(document.createElement("video").requestPictureInPicture);
  const displayCap = () => !!(navigator.mediaDevices &&
                              navigator.mediaDevices.getDisplayMedia);
  const supported  = () => videoPiP();

  function cleanup(){
    if(cTimer){ clearInterval(cTimer); cTimer = null; }
    if(cStream) cStream.getTracks().forEach(t=>t.stop());
    if(vStream) vStream.getTracks().forEach(t=>t.stop());
    if(vEl){ vEl.srcObject = null;
             if(vEl.parentNode) vEl.parentNode.removeChild(vEl); }
    if(cCanvas && cCanvas.parentNode) cCanvas.parentNode.removeChild(cCanvas);
    vEl = null; vStream = null; cCanvas = null; cCtx = null; cStream = null;
  }

  /* --- основной путь: захват всей страницы -> PiP --- */
  function openPagePiP(stream){
    vStream = stream;
    vEl = document.createElement("video");
    vEl.muted = true;
    vEl.playsInline = true;
    /* видео вне экрана: PiP работает, элемент на страницу не выводится */
    vEl.style.cssText =
      "position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0";
    document.body.appendChild(vEl);
    vEl.srcObject = stream;
    const track = stream.getVideoTracks()[0];
    /* «Прекратить показ» в плеере или конец захвата — всё убираем */
    track.addEventListener("ended", cleanup);
    const open = () => {
      vEl.requestPictureInPicture().then(()=>{
        vEl.addEventListener("leavepictureinpicture", cleanup, { once:true });
        /* фокус уводим с окна браузера; свернуть окно сам браузер не даёт */
        try{ window.blur(); }catch(e){}
      }).catch(err=>{
        console.warn("PiP не открылся:", err);
        cleanup();
      });
    };
    vEl.play().then(open).catch(open);
  }

  function requestPage(){
    return navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 15 },
      audio: false,
      preferCurrentTab: true,        /* текущая вкладка предвыбрана */
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",   /* без кнопки смены вкладки в плеере */
      monitorTypeSurfaces: "exclude" /* в выборе — только вкладки и окна */
    });
  }

  /* --- резервный путь v4: кадр + оверлеи рисуются на скрытом canvas ---
     Живёт только пока вкладка активна (в фоне таймеры душируются). */
  function drawFallback(){
    if(!cCanvas) return;
    const ctx = cCtx, W = cCanvas.width, H = cCanvas.height;
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, 0, W, H);
    const img = (window.ObsModule && ObsModule.getSink()) ||
                document.getElementById("obs-stream");
    if(img && img.naturalWidth){
      ctx.drawImage(img, 0, 0, W, H);
      if(window.ParserModule && ParserModule.drawOverlaysOn)
        ParserModule.drawOverlaysOn(ctx, W, H);
    } else {
      ctx.fillStyle = "#9aa3b5";
      ctx.font = "16px sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("Поток не активен", W/2, H/2);
    }
  }
  function fallbackEnter(stageEl){
    if(!videoPiP() || vEl) return;
    const ar = parseFloat(stageEl.style.getPropertyValue("--an-ar")) || 16/9;
    const W = Math.max(320, Math.round(stageEl.clientWidth || 640));
    const H = Math.max(180, Math.round(W / ar));
    cCanvas = document.createElement("canvas");
    cCanvas.width = W; cCanvas.height = H;
    cCtx = cCanvas.getContext("2d");
    vEl = document.createElement("video");
    vEl.muted = true;
    vEl.playsInline = true;
    vEl.style.cssText =
      "position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0";
    document.body.appendChild(vEl);
    cStream = cCanvas.captureStream(15);
    vEl.srcObject = cStream;
    cTimer = setInterval(drawFallback, 120);
    drawFallback();
    const open = () => {
      vEl.requestPictureInPicture().then(()=>{
        vEl.addEventListener("leavepictureinpicture", cleanup, { once:true });
        try{ window.blur(); }catch(e){}
      }).catch(err=>{
        console.warn("PiP (резерв) не открылся:", err);
        cleanup();
      });
    };
    vEl.play().then(open).catch(open);
  }

  async function toggle(stageEl){
    if(vEl && document.pictureInPictureElement){
      document.exitPictureInPicture().catch(cleanup);
      return;
    }
    if(!videoPiP()) return;
    if(vEl) cleanup();
    if(displayCap()){
      let stream = null;
      try{ stream = await requestPage(); }catch(e){ stream = null; }
      if(stream){ openPagePiP(stream); return; }
    }
    fallbackEnter(stageEl);
  }

  /* API сохранён прежним (parser.js не менялся): для видеопути adopt() —
     пусто, сцена остаётся на странице, а в плеер идёт живой снимок
     всей вкладки — всё обновляется само. */
  function adopt(){}

  const api = { supported, toggle, adopt,
                get active(){ return !!vEl; } };
  /* v4 (критичный фикс): const на верхнем уровне НЕ создаёт свойство window.
     Назначаем явно, иначе parser.js не увидит модуль и кнопка будет неактивна. */
  window.RenderModule = api;
  return api;
})();
