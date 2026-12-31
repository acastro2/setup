(function(){
  var root=document.documentElement, KEY="ops-theme", mq=window.matchMedia("(prefers-color-scheme: dark)");
  var btns=[].slice.call(document.querySelectorAll("[data-theme-toggle]"));
  function sys(){var t=root.getAttribute("data-theme"); return t?t==="dark":mq.matches}
  function isDark(){var m=root.getAttribute("data-mode"); return m?m==="dark":sys()}
  function paint(){var d=isDark(); btns.forEach(function(b){b.setAttribute("aria-pressed",String(d)); b.setAttribute("aria-label",d?"Switch to light theme":"Switch to dark theme"); b.title=b.getAttribute("aria-label");});}
  function set(dark){
    if(dark===sys()){root.removeAttribute("data-mode"); try{localStorage.removeItem(KEY)}catch(e){}}
    else{root.setAttribute("data-mode",dark?"dark":"light"); try{localStorage.setItem(KEY,dark?"dark":"light")}catch(e){}}
    paint();
  }
  try{var saved=localStorage.getItem(KEY); if(saved==="dark"||saved==="light") root.setAttribute("data-mode",saved);}catch(e){}
  paint();
  btns.forEach(function(b){b.addEventListener("click",function(){
    var next=!isDark(), r=b.getBoundingClientRect();
    var still=root.getAttribute("data-motion")==="off"||window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!document.startViewTransition||still){set(next); return;}
    root.style.setProperty("--vx",(r.left+r.width/2)+"px"); root.style.setProperty("--vy",(r.top+r.height/2)+"px");
    document.startViewTransition(function(){set(next)});
  });});
  if(mq.addEventListener) mq.addEventListener("change",paint);
  new MutationObserver(paint).observe(root,{attributes:true,attributeFilter:["data-theme","data-mode"]});
})();
