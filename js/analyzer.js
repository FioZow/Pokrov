/* analyzer.js — Pokrov: анализатор раздач (ЗАГЛУШКА логики).
   Вход: состояние раздачи из parser.js + история действий.
   Выход: несколько вариантов действия с весами (сумма весов = 100).
   Каждый вариант: { type, action, sizePct, weight }.
   type: allin | fold | call | raise — по нему красится оверлей. */
const AnalyzerModule = (function(){
  const STREETS = ["Префлоп","Флоп","Тёрн","Ривер"];

  /* ТОЧКА ЗАМЕНЫ: эквити, диапазоны оппонентов, GTO-дерево. Пока —
     прозрачная эвристика от силы руки и улицы, чтобы конвейер работал. */
  function analyze(state){
    const s = (state && state.hero && state.hero.handStrength) || 0.5;
    const streetIdx = Math.max(0, STREETS.indexOf(state && state.street));
    const options = [];

    if(s >= 0.8){
      /* премиум-рука: пуш, вес растёт с улицей */
      options.push({ type:"allin", action:"Пуш", sizePct:100, weight: 38 + streetIdx*10 });
      options.push({ type:"raise", action:"Рейз", sizePct:75,  weight: 25 - streetIdx*4 });
      options.push({ type:"call",  action:"Колл", sizePct:null, weight: Math.max(5, 20 - streetIdx*3) });
      options.push({ type:"fold",  action:"Фолд", sizePct:null, weight: 3 });
    } else if(s >= 0.66){
      options.push({ type:"raise", action:"Рейз", sizePct:75,  weight: 52 });
      options.push({ type:"raise", action:"Рейз", sizePct:150, weight: 18 });
      options.push({ type:"call",  action:"Колл", sizePct:null, weight: Math.max(6, 20 - streetIdx*4) });
      options.push({ type:"fold",  action:"Фолд", sizePct:null, weight: 5 });
    } else if(s >= 0.45){
      options.push({ type:"call",  action:"Колл", sizePct:null, weight: 45 - streetIdx*5 });
      options.push({ type:"raise", action:"Рейз", sizePct:60,  weight: 20 });
      options.push({ type:"fold",  action:"Фолд", sizePct:null, weight: 28 + streetIdx*5 });
    } else {
      options.push({ type:"fold",  action:"Фолд", sizePct:null, weight: 58 + streetIdx*4 });
      options.push({ type:"call",  action:"Колл", sizePct:null, weight: Math.max(8, 30 - streetIdx*7) });
      options.push({ type:"raise", action:"Рейз", sizePct:50,  weight: 8 });
    }

    const total = options.reduce((a,o)=>a+Math.max(0,o.weight), 0) || 1;
    options.forEach(o=>{ o.weight = Math.max(0, Math.round(o.weight*100/total)); });
    options.sort((a,b)=>b.weight - a.weight);

    return { engine:"stub-v2", evaluatedAt:new Date().toISOString(), options };
  }

  return { analyze, init(){} };
})();
