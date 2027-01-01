# Ops Console: Motion, Theme Toggle, and Brand Derivation

## Motion

On screens, motion is part of the system. Alex likes purposeful motion: build it in by default on web pages, dashboards, heroes and presented slides, not only when asked.

**Every motion has one of four jobs.** If it has none, remove it.

| Job | Meaning | Examples |
|---|---|---|
| Orient | Where did this come from, where did it go | Modal rise, menu from its button, tab pill slide, slide change |
| Confirm | The thing you did worked | Button dip, toggle glide, row flash, toast |
| Live | This is happening right now | LED pulse, marching dashes, cursor blink, spinner |
| Order | Read this first, then this | Type-on title, boot sequence, bullet builds |

**Character:** quick and mechanical, like a terminal and a well-built instrument. It eases out, never bounces, never travels far.

### Tokens

| Duration | Value | Use |
|---|---|---|
| instant | 80ms | Press, hover, tooltip exit |
| fast | 150ms | Toggles, small state changes, all exits |
| base | 220ms | Panels, menus, modals, tab slide, accordion, slide change |
| slow | 360ms | Full view or page change |
| data | 600ms | Charts, meters, count-up |

| Curve | Value | Use |
|---|---|---|
| out | `cubic-bezier(.2,.8,.2,1)` | Anything arriving |
| in | `cubic-bezier(.4,0,1,1)` | Anything leaving |
| move | `cubic-bezier(.6,0,.2,1)` | Anything sliding from one place to another |
| step | `steps(n)` | Text and digits: type-on, count-up, cursor, spinner |

```css
:root{--t-instant:80ms;--t-fast:150ms;--t-base:220ms;--t-slow:360ms;--t-data:600ms;
  --e-out:cubic-bezier(.2,.8,.2,1);--e-in:cubic-bezier(.4,0,1,1);--e-move:cubic-bezier(.6,0,.2,1)}
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
@keyframes fade{from{opacity:0}}
@keyframes wipe{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
@keyframes grow{from{transform:scaleY(0)}}   /* transform-origin: bottom */
@keyframes fillx{from{transform:scaleX(0)}}  /* transform-origin: left */
@keyframes draw{from{stroke-dashoffset:var(--len)}}
@keyframes march{to{stroke-dashoffset:-18}}
@keyframes pulse{50%{opacity:.35}}
@keyframes blink{50%{opacity:0}}
```

### Limits

- Animate `transform` and `opacity` only, plus `stroke-dashoffset` for lines and `clip-path` for the strip wipe. Never animate layout properties except an accordion's grid row.
- Distances are short: 4 to 12px. Scale only between 0.98 and 1. Rotation only for a disclosure arrow (90 degrees).
- Exits use the `in` curve and run about a third faster than the matching entrance.
- Entrance motion runs once. Only the Live job loops.
- Budget per view: one type-on, at most two looping elements in sight (an isometric scene counts as one and keeps its own loop budget, set in the [scenes guide](../scenes/guide.md)), entrance choreography finished within 500ms (the title's type-on may take up to 700ms), and nothing that blocks a click.
- The page must be complete and readable with no motion at all. Write the resting state first; animations play from it with `animation-fill-mode: both`. Never leave content at opacity 0 waiting for a script.

### Patterns

- **Type-on (signature):** the page or cover title types itself character by character with `step`, cursor solid while typing, then the cursor starts its 1s hard blink. About 30ms per character, capped at 700ms total. Once per page load. Keep the full title in `aria-label` so screen readers get it at once.
- **Boot sequence:** panels arrive in reading order, 60ms apart, at most six staggered (later ones arrive with the sixth). Per panel: the strip header wipes in left to right (180ms), then the body rises 6px and fades in (base, out).
- **Header follow-through:** after the type-on, lead text, buttons and stat row rise in 60ms apart.
- **Count-up:** stat values tick from 0 to the value in 12 steps over 600ms, tabular numerals. Never for values the reader must compare mid-animation.
- **Chart draw:** bars grow from the baseline (data, out, 20ms stagger); lines draw left to right with `stroke-dashoffset` (about 700ms, move, 90ms stagger per series); meters, horizontal bars, timeline blocks and roadmap bars fill from the left; rings, gauges and donut parts sweep clockwise; points, tiles, ribbons, area washes and labels fade in after the lines. Once, when the chart first appears, and not again on resize or refresh.
- **LED pulse:** the dot on a live status pulses on a 2s loop. Only for state that is live right now.
- **Marching dashes:** a dashed stroke whose dash offset moves (0.9s linear loop) marks the focus path in a diagram, an asynchronous edge that is flowing, or a drop zone while a file is over it. Still when idle.
- **Row flash:** when a row's status changes, its background flashes once with a tint of the new status color and fades over 700ms. Pair it with the pill change, and a toast when the change came from elsewhere.
- **Overlays:** scrim fades in (fast). Modal rises 8px and fades in (base, out), exits in fast. Menu scales from 0.98 at its trigger corner (fast in, instant out). Tooltip waits 120ms, then fades in. Toast rises 12px from its corner, auto-dismisses, exits fast.
- **Controls:** buttons dip 1px on press (instant). The selected pill in a segmented control or tab row slides to the new option (base, move). Toggle knob glides (fast, move). Accordion opens by animating its grid row from 0fr to 1fr (base, move) while the arrow turns 90 degrees.
- **Loading:** a braille text spinner at 80ms per frame (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`) next to a verb, then results arriving line by line as a log stream, ending in a muted summary and the cursor. Progress meters fill as real progress arrives.
- **View change:** outgoing content fades out (fast), incoming rises 6px and fades in (base). A full page change may use slow.
- **Scroll:** a section below the fold may play its entrance once when it enters the viewport. Nothing is linked to scroll position.

### By medium

- **Web pages, dashboards, heroes:** all patterns apply. Use CSS for everything except type-on, count-up and the log stream, which need a few lines of script.
- **Slides, presented:** slide change = fade plus 8px rise (base). Bullets build one per click by appearing in place (fast fade), never flying in. Cover title types on. Charts grow when their slide arrives. In PowerPoint, Keynote and Google Slides map these to Fade (0.2s) for slide changes, Appear or Fade for builds, and Wipe from left for bars and strips. Never Morph, Zoom, Spin, Bounce or any 3D transition.
- **Slides and documents, exported (PDF, Word, print):** no motion. Show the finished state: full title, final numbers, static cursor.
- **CLI:** the text spinner and line-by-line output, only on a TTY. Plain line output otherwise.
- **Email, spreadsheets:** none.

### Reduced motion

Under `prefers-reduced-motion: reduce`, or a user switch: no transforms, no type-on, no count-up, no loops. The title, numbers and charts appear in their final state at once; the cursor and LED are static; overlays may keep a 100ms opacity fade. While loading, the spinner becomes the static word `working`; once loading finishes, replace it with the final status, the Lucide `circle-check` icon plus its visible word (`OK`), rather than leaving `working` on a completed panel.

### Never

Bounce, spring, overshoot, elastic, spin, zoom or flip. Parallax, scroll-linked effects, blur or glow sweeps. Shimmer skeletons, bouncing dots, circular spinners. Hover effects that move layout. Auto-playing carousels. Motion that repeats to get attention.

## Theme toggle

Every web page, artifact, dashboard and blog page ships with a light and dark toggle. Add it without being asked. It is not used on slides, documents, PDFs or email.

- **What it is:** one round icon button. Light shows the Lucide `sun` icon; dark shows the Lucide `moon` icon. Outline style at 1.5 stroke to match the Lucide icon set.
- **Icon motion:** going dark, the sun's rays pull in one after another and the core shrinks away, then the moon draws itself along its outline. Going light runs in reverse: the moon un-draws, the rays extend. No rotation.
- **Page motion:** the new theme spreads across the page as a circle growing from the button (360ms, move curve), using the View Transitions API. Browsers without it switch at once. Reduced motion switches at once.
- **Behavior:** the page follows the system setting until the button is pressed, then remembers the choice in `localStorage`. Pressing back to the system's own setting clears the saved choice, so the page follows the system again. There is no third "auto" state to show.
- **Placement:** with a top bar, it is the last control on the right. With no top bar, add the `fixed` class: top-right corner, 12px from the top and 16px from the side, above all content.
- **Size:** 36px, growing to 44px on touch screens. Surface fill, solid line border.
- **Accessibility:** a real `button` with `aria-pressed` (true = dark) and an `aria-label` that names the action ("Switch to dark theme").
- The toggle sets `data-mode` on the root element. The page needs these four rules so `light-dark()` follows it:

```css
@media (prefers-color-scheme: dark){ :root:not([data-theme="light"]){ color-scheme:dark } }
:root[data-theme="dark"]{ color-scheme:dark }
:root[data-mode="light"]{ color-scheme:light }
:root[data-mode="dark"]{ color-scheme:dark }
```

Markup (repeat the button anywhere; all copies stay in sync):

```html
<button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
```

Styles:

```css
.theme-btn{display:grid;place-items:center;width:36px;height:36px;padding:0;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--fg);cursor:pointer;flex:none;transition:transform 80ms cubic-bezier(.2,.8,.2,1)}
.theme-btn:active{transform:translateY(1px) scale(.96)}
@media (pointer:coarse){.theme-btn{width:44px;height:44px}}
.theme-btn svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;overflow:visible}
.theme-btn .core,.theme-btn .rays line{transform-box:view-box;transform-origin:12px 12px;transition:transform 220ms cubic-bezier(.6,0,.2,1),opacity 150ms}
.theme-btn .rays line{transition-delay:calc(var(--i)*18ms + 120ms)}
.theme-btn .core{transition-delay:120ms}
.theme-btn .moon{stroke-dasharray:1;stroke-dashoffset:1;transition:stroke-dashoffset 220ms cubic-bezier(.4,0,1,1)}
.theme-btn[aria-pressed="true"] .core{transform:scale(.4);opacity:0;transition-delay:0ms}
.theme-btn[aria-pressed="true"] .rays line{transform:scale(.45);opacity:0;transition-delay:calc(var(--i)*18ms)}
.theme-btn[aria-pressed="true"] .moon{stroke-dashoffset:0;transition:stroke-dashoffset 360ms cubic-bezier(.6,0,.2,1) 140ms}
.theme-btn.fixed{position:fixed;z-index:80;top:calc(env(safe-area-inset-top,0px) + 12px);right:max(16px,env(safe-area-inset-right,0px))}
::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}
::view-transition-new(root){animation:theme-reveal 360ms cubic-bezier(.6,0,.2,1)}
@keyframes theme-reveal{from{clip-path:circle(0 at var(--vx,100%) var(--vy,0))}to{clip-path:circle(150vmax at var(--vx,100%) var(--vy,0))}}
@media (prefers-reduced-motion: reduce){.theme-btn *{transition:none!important}::view-transition-new(root){animation:none}}
```

Script (place after the buttons):

```js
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
```

## Brand derivation (OKLCH derive helper)

**To add or change a brand, derive the six values from one hex** (work in OKLCH; keep hue, reduce chroma only to stay in sRGB):

- light signal: the brand hex, darkened until it has at least 3:1 contrast on #EAEAE7.
- light ink: start at light signal (lightness capped at 0.55), darken until at least 4.8:1 on #EAEAE7.
- dark signal: lightness at least 0.70, chroma at most 0.17, lightened until at least 6:1 on #151719.
- dark ink: dark signal plus 0.04 lightness, chroma at most 0.15.
- on-signal: #111111 or #FFFFFF, whichever has more contrast against that theme's signal.

Reference implementation (run it; do not eyeball):

```js
function hex2rgb(h){h=h.replace('#','');return [0,2,4].map(i=>parseInt(h.slice(i,i+2),16)/255)}
function lin(c){return c<=0.04045?c/12.92:Math.pow((c+0.055)/1.055,2.4)}
function gam(x){return x<=0.0031308?12.92*x:1.055*Math.pow(x,1/2.4)-0.055}
function lum(h){var r=hex2rgb(h).map(lin);return 0.2126*r[0]+0.7152*r[1]+0.0722*r[2]}
function contrast(a,b){var x=lum(a),y=lum(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05)}
function toLch(hex){var r=hex2rgb(hex).map(lin),l=Math.cbrt(0.4122214708*r[0]+0.5363325363*r[1]+0.0514459929*r[2]),m=Math.cbrt(0.2119034982*r[0]+0.6806995451*r[1]+0.1073969566*r[2]),s=Math.cbrt(0.0883024619*r[0]+0.2817188376*r[1]+0.6299787005*r[2]);
 var L=0.2104542553*l+0.793617785*m-0.0040720468*s,a=1.9779984951*l-2.428592205*m+0.4505937099*s,b=0.0259040371*l+0.7827717662*m-0.808675766*s;return [L,Math.hypot(a,b),Math.atan2(b,a)]}
function lchRgb(L,C,h){var a=C*Math.cos(h),b=C*Math.sin(h),l=Math.pow(L+0.3963377774*a+0.2158037573*b,3),m=Math.pow(L-0.1055613458*a-0.0638541728*b,3),s=Math.pow(L-0.0894841775*a-1.291485548*b,3);
 return [4.0767416621*l-3.3077115913*m+0.2309699292*s,-1.2684380046*l+2.6097574011*m-0.3413193965*s,-0.0041960863*l-0.7034186147*m+1.707614701*s]}
function toHex(L,C,h){var r;for(;;){r=lchRgb(L,C,h);if(C<=0||r.every(x=>x>=-0.0005&&x<=1.0005))break;C-=0.004}
 return '#'+r.map(x=>Math.round(gam(Math.max(0,Math.min(1,x)))*255).toString(16).padStart(2,'0')).join('').toUpperCase()}
function derive(brand){
 var p=toLch(brand),L=p[0],C=p[1],h=p[2],LB='#EAEAE7',DB='#151719';
 var l=L;while(l>0.2&&contrast(toHex(l,C,h),LB)<3)l-=0.01; var sigL=toHex(l,C,h);
 var li=Math.min(l,0.55);while(li>0.15&&contrast(toHex(li,C,h),LB)<4.8)li-=0.01; var inkL=toHex(li,C,h);
 var d=Math.max(L,0.7),cd=Math.min(C,0.17);while(d<0.92&&contrast(toHex(d,cd,h),DB)<6)d+=0.01;
 var sigD=toHex(d,cd,h),inkD=toHex(Math.min(0.93,d+0.04),Math.min(cd,0.15),h);
 var on=c=>contrast(c,'#111111')>=contrast(c,'#FFFFFF')?'#111111':'#FFFFFF';
 return {light:{signal:sigL,ink:inkL,on:on(sigL)},dark:{signal:sigD,ink:inkD,on:on(sigD)}};
}
```

The ops-orange preset is hand-tuned; keep its table values instead of re-deriving.
