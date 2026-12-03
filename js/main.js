/* main.js — Pokrov: загрузка страниц и вызов init() модулей. */
const modules = {
  obs: ObsModule,
  analyzer: ParserModule,
  parser: ParserSetupModule
};

async function showPage(name){
  if(!modules[name]) return;
  const host = document.getElementById("content");
  if(!host) return;
  try{
    const res = await fetch("pages/" + name + ".html");
    if(!res.ok) throw new Error("HTTP " + res.status);
    host.innerHTML = await res.text();
  }catch(e){
    host.innerHTML = '<p>Не удалось загрузить страницу: ' + e.message +
      '. Запустите проект через локальный http-сервер, например: python -m http.server</p>';
    return;
  }
  document.querySelectorAll(".menu-btn").forEach(b=>
    b.classList.toggle("active", b.dataset.page === name));
  const m = modules[name];
  if(m && typeof m.init === "function") m.init(host);
}

document.addEventListener("DOMContentLoaded", ()=>{
  document.querySelectorAll("[data-page]").forEach(btn=>{
    btn.onclick = ()=> showPage(btn.dataset.page);
  });
  showPage("obs");
});
