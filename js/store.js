/* store.js — Pokrov: общий объект состояния приложения.
   Всё, что должно переживать переключение вкладок (и перезагрузку страницы):
   статус потока, конфиг парсера, сессия раздач. */
window.AppStore = (function(){
  const KEY = "pokrov.store.v1";
  const data = {
    stream: { frameCount: 0 },
    parser: { mode: "auto", layout: "1x1", manual: [], minInterval: 1000,
              active: false, tables: {} }
  };
  const listeners = [];

  function deepMerge(dst, src){
    for(const k in src){
      if(src[k] && typeof src[k] === "object" && !Array.isArray(src[k]) &&
         dst[k] && typeof dst[k] === "object") deepMerge(dst[k], src[k]);
      else dst[k] = src[k];
    }
  }
  function load(){
    try{ const raw = localStorage.getItem(KEY); if(raw) deepMerge(data, JSON.parse(raw)); }
    catch(e){}
  }
  function save(){
    try{ localStorage.setItem(KEY, JSON.stringify(data)); }catch(e){}
  }
  function get(key){
    let obj = data;
    for(const p of key.split(".")){ if(obj == null) return undefined; obj = obj[p]; }
    return obj;
  }
  function set(key, value, silent){
    const parts = key.split(".");
    let obj = data;
    for(let i = 0; i < parts.length - 1; i++){
      if(typeof obj[parts[i]] !== "object" || obj[parts[i]] === null) obj[parts[i]] = {};
      obj = obj[parts[i]];
    }
    obj[parts[parts.length - 1]] = value;
    if(!silent) listeners.forEach(fn=>{ try{ fn(key); }catch(e){} });
    save();
  }
  function on(fn){ listeners.push(fn); }

  load();
  return { get, set, on, save, data };
})();
