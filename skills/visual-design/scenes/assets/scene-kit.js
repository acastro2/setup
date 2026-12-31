/* Ops Console scenes 1.2: isometric SVG drawn from tokens.
   World: x runs down-right, y runs down-left, z is up. The camera looks from +x +y +z. */
function Scene(){this.it=[];this.n=0}
(function(){
var K=0.866,E=1e-4,P=Scene.prototype;
function U(x,y,z){return [(x-y)*K,(x+y)*0.5-(z||0)]}
function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;")}
var UID=0;
P._add=function(o){o.seq=this.n++;o.o=o.o||{};this.it.push(o);return this};

/* ---------- parts ---------- */
/* block a x b x h with its back corner at (x,y,z).
   o: tone r(round corners) glyph mono logo led halo float hoist seq lift group title lv legs
      screws inset rack rackHot vents marks:[{f:"left|right|top", r:[u0,v0,u1,v1]|l:[u0,v0,u1,v1]|d:[u,v], t, open}] */
P.tile=function(x,y,z,a,b,h,o){o=o||{};
  if(!o.tone&&h<=.45&&a>=3&&b>=3){var o2={tone:"floor"};for(var kk in o)o2[kk]=o[kk];o=o2}
  if(o.legs!=null&&z>0){var f=o.legs===true?0:o.legs,w=.14,d=Math.min(.3,a/6,b/6),q={tone:o.legTone||"paper",group:o.group,lv:o.lv,_leg:1};
    [[x+d,y+d],[x+a-d-w,y+d],[x+d,y+b-d-w],[x+a-d-w,y+b-d-w]].forEach(function(c){this._add({k:"tile",bx:[c[0],c[1],f,c[0]+w,c[1]+w,z],o:q})},this)}
  return this._add({k:"tile",bx:[x,y,z,x+a,y+b,z+h],o:o})};
/* field of tiles. o: size gap h tone r float group, and per cell "c,r" maps: hot glyphs monos seqs heights */
P.grid=function(x,y,z,cols,rows,o){o=o||{};var s=o.size||1,g=o.gap==null?0.18:o.gap;
  for(var r=0;r<rows;r++)for(var c=0;c<cols;c++){var k=c+","+r;
    this.tile(x+c*(s+g),y+r*(s+g),z,s,s,(o.heights&&o.heights[k])||(o.h==null?0.3:o.h),{tone:(o.hot&&o.hot[k])||o.tone||"paper",r:o.r,group:o.group,lift:o.lift,float:o.float,lv:o.lv,rack:o.rack,glyph:o.glyphs&&o.glyphs[k],mono:o.monos&&o.monos[k],seq:o.seqs&&o.seqs[k]})}
  return this};
/* upright cylinder, centre (x,y), radius r. o: tone bands glyph led halo float seq group lv */
P.cyl=function(x,y,z,r,h,o){return this._add({k:"cyl",cx:x,cy:y,r:r,bx:[x-r,y-r,z,x+r,y+r,z+h],o:o||{}})};
/* gable roof over the footprint a x b. o: ridge("x"|"y") tone group lv */
P.roof=function(x,y,z,a,b,h,o){return this._add({k:"roof",bx:[x,y,z,x+a,y+b,z+h],o:o||{}})};
/* box-built agent standing at (x,y,z). o: face("right"|"left") carry walk:[x2,y2] dur s group */
P.bot=function(x,y,z,o){o=o||{};var m=o.s||1;return this._add({k:"bot",x:x,y:y,z:z,bx:[x-.34*m,y-.34*m,z,x+.34*m,y+.34*m,z+1.45*m],o:o})};
/* upright screen w wide, h tall, standing on the line y. o: bars hot group */
P.screen=function(x,y,z,w,h,o){return this._add({k:"screen",bx:[x,y,z,x+w,y+.14,z+h],o:o||{}})};
/* line through world points. kind: wire sync async hot blocked. o: arrow packet dur group free */
P.path=function(pts,kind,o){return this._add({k:"path",pts:pts.map(function(p){return [p[0],p[1],p[2]||0]}),kind:kind||"wire",o:o||{}})};
/* dashed boundary on the plane z (o.z) from (x0,y0) to (x1,y1) */
P.zone=function(x0,y0,x1,y1,label,o){o=o||{};var z=o.z||0;return this._add({k:"zone",label:label,bx:[x0,y0,z,x1,y1,z],o:o})};
/* photograph lying flat on a slab top */
P.photo=function(x,y,z,a,b,href,o){return this._add({k:"photo",href:href,bx:[x,y,z,x+a,y+b,z],o:o||{}})};
/* dotted ground of radius R around (cx,cy) */
P.ground=function(cx,cy,R){return this._add({k:"ground",cx:cx,cy:cy,R:R})};
/* label on a dotted leader. side: "left" "right" or omit for automatic. o: sub cap dx dy group lv */
P.callout=function(x,y,z,text,side,o){return this._add({k:"call",x:x,y:y,z:z,text:text,side:side,o:o||{}})};
/* boxed card on a dotted leader. o: sub note kind:"prompt" dx dy group */
P.card=function(x,y,z,text,side,o){return this._add({k:"card",x:x,y:y,z:z,text:text,side:side,o:o||{}})};

/* ---------- geometry helpers ---------- */
function hull(b){return [U(b[0],b[1],b[5]),U(b[3],b[1],b[5]),U(b[3],b[1],b[2]),U(b[3],b[4],b[2]),U(b[0],b[4],b[2]),U(b[0],b[4],b[5])]}
function sbox(b){return [(b[0]-b[4])*K,(b[3]-b[1])*K,(b[0]+b[1])*.5-b[5],(b[3]+b[4])*.5-b[2]]}
function planOf(i){var b=i.bx,p=[],n,a,r=i.k==="cyl"?i.r:Math.min(i.o.r||0,(b[3]-b[0])/2,(b[4]-b[1])/2);
  if(i.k==="cyl"){for(n=0;n<24;n++){a=n/24*2*Math.PI;p.push([i.cx+r*Math.cos(a),i.cy+r*Math.sin(a)])}return p}
  if(!r)return [[b[0],b[1]],[b[3],b[1]],[b[3],b[4]],[b[0],b[4]]];
  [[b[3]-r,b[1]+r,-90],[b[3]-r,b[4]-r,0],[b[0]+r,b[4]-r,90],[b[0]+r,b[1]+r,180]].forEach(function(c){for(n=0;n<=5;n++){a=(c[2]+n*18)*Math.PI/180;p.push([c[0]+r*Math.cos(a),c[1]+r*Math.sin(a)])}});
  return p}

/* painter's order from true depth: for every pair that overlaps on screen, the one on the camera side of a separating plane is drawn later */
function settle(L){var n=L.length,adj=[],deg=[],i,j,a,b,A,B,fa,fb,pen=[],cyc=0,out=[],done=[];
  for(i=0;i<n;i++){adj.push([]);deg.push(0);L[i].sb=sbox(L[i].bx);b=L[i].bx;L[i].key=L[i].pri*1e5+(b[0]+b[3]+b[1]+b[4]+b[2]+b[5])/2+(L[i].bias||0)}
  for(i=0;i<n;i++){A=L[i].sb;a=L[i].bx;for(j=i+1;j<n;j++){B=L[j].sb;if(A[0]>=B[1]-E||B[0]>=A[1]-E||A[2]>=B[3]-E||B[2]>=A[3]-E)continue;b=L[j].bx;
    fa=a[0]>=b[3]-E||a[1]>=b[4]-E||a[2]>=b[5]-E;fb=b[0]>=a[3]-E||b[1]>=a[4]-E||b[2]>=a[5]-E;
    if(fa&&!fb){adj[j].push(i);deg[i]++}else if(fb&&!fa){adj[i].push(j);deg[j]++}else if(!fa&&!fb)pen.push([L[i],L[j]])}}
  for(var c=0;c<n;c++){var best=-1,forced=-1;for(i=0;i<n;i++){if(done[i])continue;if(!deg[i]){if(best<0||L[i].key<L[best].key)best=i}else if(forced<0||L[i].key<L[forced].key)forced=i}
    if(best<0){best=forced;cyc++}done[best]=1;out.push(L[best]);for(j=0;j<adj[best].length;j++)deg[adj[best][j]]--}
  return {list:out,pen:pen,cycles:cyc}}
function extent(poly,ya,yb,sign){var best=null,n=poly.length,i,p,q,t;function take(v){if(best==null||sign*v>sign*best)best=v}
  for(i=0;i<n;i++){p=poly[i];q=poly[(i+1)%n];if(p[1]>=ya&&p[1]<=yb)take(p[0]);
    [ya,yb].forEach(function(y){if((p[1]-y)*(q[1]-y)<0){t=(y-p[1])/(q[1]-p[1]);take(p[0]+t*(q[0]-p[0]))}})}
  return best}
function inPoly(pt,poly){var c=false,n=poly.length,i,j;for(i=0,j=n-1;i<n;j=i++){var a=poly[i],b=poly[j];if((a[1]>pt[1])!==(b[1]>pt[1])&&pt[0]<(b[0]-a[0])*(pt[1]-a[1])/(b[1]-a[1])+a[0])c=!c}return c}

/* ---------- render ---------- */
P.render=function(width,opt){
  opt=opt||{};var icon=!!opt.icon,pad=opt.pad==null?(icon?2:12):opt.pad,mo=icon?false:opt.motion!==false,avail=width-2*pad,ex=opt.explode||0;
  var L=[],labels=[],ground=null,maxLv=0,segN={};
  this.it.forEach(function(i){
    if(i.o.lv>maxLv)maxLv=i.o.lv;
    if(i.k==="ground"){ground=i;return}
    if(i.k==="call"||i.k==="card"){labels.push(i);return}
    if(i.k==="path"){var n=i.pts.length-1;segN[i.seq]=n;for(var s=0;s<n;s++){var p=i.pts[s],q=i.pts[s+1];L.push({k:"seg",path:i,s:s,last:s===n-1,o:i.o,pri:3,bx:[Math.min(p[0],q[0]),Math.min(p[1],q[1]),Math.min(p[2],q[2]),Math.max(p[0],q[0]),Math.max(p[1],q[1]),Math.max(p[2],q[2])]})}return}
    i.pri=i.k==="photo"?1:i.k==="zone"?2:4;i.bias=i.o.order||0;L.push(i)});
  var S=settle(L),solids=L.filter(function(i){return i.pri===4});
  /* world bounds in unit screen space */
  var b=[1e9,-1e9,1e9,-1e9];L.forEach(function(i){var s=i.sb,up=i.o.hoist?1.4:0;if(i.k==="bot"&&i.o.walk){var w=U(i.o.walk[0],i.o.walk[1],i.z);b[0]=Math.min(b[0],w[0]-.4);b[1]=Math.max(b[1],w[0]+.4);b[3]=Math.max(b[3],w[1]+.3)}
    if(i.o.move){var mvv=U(i.o.move[0],i.o.move[1],i.o.move[2]||0);b[0]=Math.min(b[0],s[0]+mvv[0]);b[1]=Math.max(b[1],s[1]+mvv[0]);b[2]=Math.min(b[2],s[2]+mvv[1]);b[3]=Math.max(b[3],s[3]+mvv[1])}
    b[0]=Math.min(b[0],s[0]);b[1]=Math.max(b[1],s[1]);b[2]=Math.min(b[2],s[2]-up);b[3]=Math.max(b[3],s[3])});
  if(b[0]>b[1])b=[0,1,0,1];
  var sw=b[1]-b[0],sh=b[3]-b[2],uFull=icon?Math.min(opt.maxUnit||avail,avail/Math.max(sw,sh,E)):Math.min(opt.maxUnit||44,avail/sw),hulls=solids.map(function(i){return hull(i.bx)}),zhulls=hulls.concat(L.filter(function(i){return i.k==="zone"}).map(function(i){return hull(i.bx)}));
  /* label metrics */
  labels.forEach(function(i){var t=String(i.text),w,h,pr=i.o.kind==="prompt";i.pin=i.band=null;
    if(i.k==="call"){w=t.length*(i.o.cap?7.7:8);if(i.o.sub)w=Math.max(w,String(i.o.sub).length*7.3);i.w=w+4;i.h=i.o.sub?33:15}
    else{w=t.length*(pr?7.9:8.5)+(pr?40:28);if(i.o.sub)w=Math.max(w,String(i.o.sub).length*7.3+28);if(i.o.note)w=Math.max(w,String(i.o.note).length*6.7+28);i.w=w;i.h=(pr?36:30)+(i.o.sub?17:0)+(i.o.note?17:0)}
    i.a=U(i.x,i.y,i.z);i.manual=i.o.dx!=null||i.o.dy!=null});
  var zones=L.filter(function(i){i.zpin=null;return i.k==="zone"&&i.label});
  function zlab(i,u){var bx=i.bx,at=i.o.at||"back",p=at==="left"?U(bx[0],bx[4],bx[2]):at==="right"?U(bx[3],bx[1],bx[2]):at==="front"?U(bx[3],bx[4],bx[2]):U(bx[0],bx[1],bx[2]),w=String(i.label).length*7.7,x=p[0]*u,y=p[1]*u;
    return at==="left"?{x:x-8-w,y:y-6,w:w,h:11,tx:x-8,ty:y+3,a:"end"}:at==="right"?{x:x+8,y:y-6,w:w,h:11,tx:x+8,ty:y+3,a:"start"}:at==="front"?{x:x-w/2,y:y+6,w:w,h:11,tx:x,ty:y+15,a:"middle"}:{x:x-w/2,y:y-16,w:w,h:11,tx:x,ty:y-7,a:"middle"}}
  function grow(o,u){zones.forEach(function(i){var z=zlab(i,u);o[0]=Math.min(o[0],z.x);o[1]=Math.max(o[1],z.x+z.w);o[2]=Math.min(o[2],z.y);o[3]=Math.max(o[3],z.y+z.h)});return o}
  function place(u,az){var mid=(b[0]+b[1])/2*u,sides={left:[],right:[]};
    labels.forEach(function(i){var ax=i.a[0]*u,ay=i.a[1]*u;i.ax=ax;i.ay=ay;
      if(i.manual){var dir=i.side==="left"?-1:1,dx=i.o.dx==null?dir*30:i.o.dx,dy=i.o.dy==null?-20:i.o.dy;i.dir=dx<0||(dx===0&&dir<0)?-1:1;i.lx=i.dir>0?ax+dx:ax+dx-i.w;i.ly=ay+dy-i.h/2;return}
      var sd=i.side||(ax<mid?"left":"right");i.dir=sd==="left"?-1:1;i.cy=ay;sides[sd].push(i)});
    ["left","right"].forEach(function(sd){var a=sides[sd],sg=sd==="left"?-1:1,n,sh=0;a.sort(function(p,q){return p.ay-q.ay||p.seq-q.seq});
      for(n=1;n<a.length;n++)a[n].cy=Math.max(a[n].cy,a[n-1].cy+(a[n-1].h+a[n].h)/2+10);
      for(n=0;n<a.length;n++)sh+=a[n].cy-a[n].ay;sh=a.length?sh/a.length:0;
      a.forEach(function(i){i.cy-=sh;var ya=(i.cy-i.h/2-6)/u,yb=(i.cy+i.h/2+6)/u,edge=null;
        (az?zhulls:hulls).forEach(function(hp){var v=extent(hp,ya,yb,sg);if(v!=null&&(edge==null||sg*v>sg*edge))edge=v});
        edge=edge==null?i.ax:Math.max(sg*edge*u,sg*i.ax)*sg;i.lx=sg>0?edge+24:edge-24-i.w;i.ly=i.cy-i.h/2})});
    var o=[b[0]*u,b[1]*u,b[2]*u,b[3]*u];labels.forEach(function(i){o[0]=Math.min(o[0],i.lx);o[1]=Math.max(o[1],i.lx+i.w);o[2]=Math.min(o[2],i.ly-2);o[3]=Math.max(o[3],i.ly+i.h+2)});return grow(o,u)}
  var u=uFull,box,k,cmp=!icon&&!!opt.compact&&labels.length>0;
  /* labels clear zones as well as blocks, so no text sits on a zone's fill, unless that shrinks the drawing by more than 15% */
  function fit(az){var v=uFull;for(k=0;k<14;k++){box=place(v,az);if(box[1]-box[0]<=avail+.5)break;v=Math.max(4,v*avail/(box[1]-box[0])*0.99)}return v}
  var uz=icon?uFull:fit(true),u0=icon?uFull:fit(false),AZ=uz>=u0*0.85;
  if(!cmp&&!icon){u=AZ?uz:u0;
    if(labels.length&&opt.compact!==false&&(u<uFull*0.58||u<9))cmp=true}
  var band={top:0,bottom:0},legend=[],pins=0;
  if(cmp){u=uFull;box=[b[0]*u,b[1]*u-10,b[2]*u,b[3]*u];
    labels.forEach(function(i){i.ax=i.a[0]*u;i.ay=i.a[1]*u;if(i.k==="card"){var bn=(i.o.dy==null?-1:i.o.dy)<0?"top":"bottom";i.band=bn;i.w=Math.min(i.w,avail);if(i.o.note)i.h-=17;i.off=band[bn];band[bn]+=i.h+12}else{i.pin=++pins;legend.push({pin:i.pin,text:i.text,sub:i.o.sub})}});
    zones.forEach(function(i,n){i.zpin=String.fromCharCode(65+n);legend.push({pin:i.zpin,text:i.label,sq:1})})}
  box=icon?[b[0]*u,b[1]*u,b[2]*u,b[3]*u]:(cmp?box:place(u,AZ));
  var rowH=legend.some(function(i){return i.sub&&(String(i.text).length+String(i.sub).length)*7.7+44>avail})?36:22,legH=legend.length?legend.length*rowH+14:0;
  var W=width,top=band.top+maxLv*ex,H=icon?W:Math.ceil(box[3]-box[2]+2*pad+top+band.bottom+legH),ox=pad+(avail-(box[1]-box[0]))/2-box[0],oy=icon?pad+(avail-(box[3]-box[2]))/2-box[2]:pad-box[2]+top,uid="sc"+(++UID)+"_",ux=K*u,uy=.5*u;
  function Q(x,y,z){var p=U(x,y,z);return [+(p[0]*u+ox).toFixed(1),+(p[1]*u+oy).toFixed(1)]}
  function pts(a){return a.map(function(p){return p[0]+","+p[1]}).join(" ")}
  function pg(cls,a,extra){return '<polygon class="'+cls+'" points="'+pts(a)+'"'+(extra||'')+'/>'}
  /* convex plan extruded from z0 to z1: two side tones, a lighter top, one outline */
  function prism(plan,z0,z1){var n=plan.length,vis=[],i,s=-1,ch=[],tone=[],out="";
    if(z1-z0>E){for(i=0;i<n;i++){var p=plan[i],q=plan[(i+1)%n],nx=q[1]-p[1],ny=-(q[0]-p[0]);vis.push(nx+ny>1e-9?(ny>nx?1:2):0)}
      for(i=0;i<n;i++)if(vis[i]&&!vis[(i+n-1)%n]){s=i;break}
      if(s>=0){for(i=s;vis[i%n];i++){ch.push(plan[i%n]);tone.push(vis[i%n]);if(i-s>n)break}ch.push(plan[i%n]);
        var m=tone.length,cut=0;while(cut<m&&tone[cut]===2)cut++;
        var T=ch.map(function(c){return Q(c[0],c[1],z1)}),B=ch.map(function(c){return Q(c[0],c[1],z0)});
        if(cut>0)out+=pg("right",T.slice(0,cut+1).concat(B.slice(0,cut+1).reverse()));
        if(cut<m)out+=pg("left",T.slice(cut).concat(B.slice(cut).reverse()));
        var d="M"+T[0][0]+" "+T[0][1]+"L"+B.map(function(c){return c[0]+" "+c[1]}).join("L")+"L"+T[m][0]+" "+T[m][1];
        for(i=1;i<m;i++){var a0=ch[i-1],a1=ch[i],a2=ch[i+1],t1=Math.atan2(a1[1]-a0[1],a1[0]-a0[0]),t2=Math.atan2(a2[1]-a1[1],a2[0]-a1[0]),dt=Math.abs(t2-t1);if(dt>Math.PI)dt=2*Math.PI-dt;if(dt>.45)d+="M"+T[i][0]+" "+T[i][1]+"L"+B[i][0]+" "+B[i][1]}
        out+='<path class="ol" d="'+d+'"/>'}}
    return out+pg("top",plan.map(function(c){return Q(c[0],c[1],z1)}))}
  function box3(x,y,z,a,bb,h){return prism([[x,y],[x+a,y],[x+a,y+bb],[x,y+bb]],z,z+h)}
  function ga(i){return i.o.group?' data-g="'+esc(i.o.group)+'"':''}
  var idx=0;function st(){return ' style="--i:'+Math.min(9,idx++)+'"'}
  function wrap(i,inner){return i.o.lv?'<g class="sc-lv" style="--lv:'+i.o.lv+'">'+inner+'</g>':inner}
  /* a point on a face of a box: u runs left to right on screen, v runs up (top face: u along x, v along y) */
  function onFace(bx,f,uu,v){return f==="left"?Q(bx[0]+uu,bx[4],bx[2]+v):f==="right"?Q(bx[3],bx[4]-uu,bx[2]+v):Q(bx[0]+uu,bx[1]+v,bx[5])}
  function marks(i){var bx=i.bx,o=i.o,a=bx[3]-bx[0],bb=bx[4]-bx[1],h=bx[5]-bx[2],M=(o.marks||[]).slice(),s="",n;
    if(o.screws){var e=Math.min(.2,a/5,bb/5);[[e,e],[a-e,e],[e,bb-e],[a-e,bb-e]].forEach(function(c){M.push({f:"top",d:c})})}
    if(o.inset){var d=o.inset===true?.22:o.inset;M.push({f:"top",l:[d,d,a-d,d]},{f:"top",l:[a-d,d,a-d,bb-d]},{f:"top",l:[a-d,bb-d,d,bb-d]},{f:"top",l:[d,bb-d,d,d]})}
    if(o.rack){for(n=1;n<o.rack;n++){M.push({f:"left",l:[0,n*h/o.rack,a,n*h/o.rack]},{f:"right",l:[0,n*h/o.rack,bb,n*h/o.rack]})}
      for(n=0;n<o.rack;n++)M.push({f:"left",d:[Math.min(.16,a/4),(n+.5)*h/o.rack],t:n===o.rackHot?"m-sig":""})}
    if(o.vents){var f=o.vents===true?"right":o.vents,fw=f==="left"?a:bb;for(n=0;n<5;n++)M.push({f:f,l:[fw*.2,h*(.3+n*.09),fw*.8,h*(.3+n*.09)]})}
    M.forEach(function(m){var p0,p1;
      if(m.r){var r=m.r,q=[onFace(bx,m.f,r[0],r[3]),onFace(bx,m.f,r[2],r[3]),onFace(bx,m.f,r[2],r[1]),onFace(bx,m.f,r[0],r[1])];
        if(m.open&&mo){var cid=uid+"c"+i.seq+"_"+(clipN++),dy=((r[3]-r[1])*(1-(m.open===true?.15:m.open))*u).toFixed(1);
          s+='<clipPath id="'+cid+'"><polygon points="'+pts(q)+'"/></clipPath><g clip-path="url(#'+cid+')">'+pg("mk sc-door "+(m.t||"m-ink"),q,' style="--dy:-'+dy+'px;--dur:'+(m.dur||6)+'s"')+'</g>'}
        else s+=pg("mk "+(m.t||"m-ink"),q)}
      else if(m.l){p0=onFace(bx,m.f,m.l[0],m.l[1]);p1=onFace(bx,m.f,m.l[2],m.l[3]);s+='<path class="m-l'+(m.t?" "+m.t:"")+'" d="M'+p0[0]+" "+p0[1]+"L"+p1[0]+" "+p1[1]+'"/>'}
      else if(m.d){p0=onFace(bx,m.f,m.d[0],m.d[1]);s+='<circle class="m-d'+(m.t?" "+m.t:"")+'" cx="'+p0[0]+'" cy="'+p0[1]+'" r="'+(m.rad||1.5)+'"/>'}});
    return s}
  var SYM={ok:"\u2713",warn:"\u25B2",crit:"\u2715",info:"i"},skippedGlyphs=[];
  function topArt(i){var bx=i.bx,o=i.o,a=bx[3]-bx[0],bb=bx[4]-bx[1],s="",sym=!o.glyph&&!o.mono&&!o.logo&&SYM[o.tone];
    if(sym){o={mono:sym,gs:.95}}
    /* an icon too small to read is a blob: below 16px across it is not drawn */
    var wantArt=!!(o.glyph||o.mono||o.logo),gsFrac=o.gs||(icon?0.68:0.6),artPx=Math.min(a,bb)*gsFrac*u;
    if(wantArt&&artPx>=16){var gs=Math.min(a,bb)*gsFrac,sc=gs/24,go=Q(bx[0]+(a-gs)/2,bx[1]+(bb-gs)/2,bx[5]),mt='matrix('+(ux*sc).toFixed(4)+' '+(uy*sc).toFixed(4)+' '+(-ux*sc).toFixed(4)+' '+(uy*sc).toFixed(4)+' '+go[0]+' '+go[1]+')';
      s+=o.logo?'<g transform="'+mt+'"><image href="'+esc(o.logo)+'" width="24" height="24"/></g>':o.glyph?'<g class="sc-glyph" transform="'+mt+'">'+o.glyph+'</g>':'<g transform="'+mt+'"><text class="sc-mono" x="12" y="17" text-anchor="middle">'+esc(o.mono)+'</text></g>'}
    else if(wantArt){skippedGlyphs.push({i:i,px:artPx})}
    if(i.o.led){var l2=Q(bx[0]+Math.min(.18,a/4),bx[1]+Math.min(.18,bb/4),bx[5]);s+='<circle class="sc-led" cx="'+l2[0]+'" cy="'+l2[1]+'" r="2.6"/>'}
    return s}
  var out="",pk={},left={},zl=[],clipN=0;
  if(ground){var gs="";for(var gx=-ground.R;gx<=ground.R;gx++)for(var gy=-ground.R;gy<=ground.R;gy++){var gd=Math.max(Math.abs(gx),Math.abs(gy))/ground.R,gp=Q(ground.cx+gx,ground.cy+gy,0);if(gp[0]<2||gp[0]>W-2)continue;gs+='<circle cx="'+gp[0]+'" cy="'+gp[1]+'" r="1" opacity="'+(1-gd*gd).toFixed(2)+'"/>'}out+='<g class="sc-dots">'+gs+'</g>';
    /* opaque zone bases, all drawn before any zone, so dots stay behind zones and overlapping zone borders still show */
    var zb="";S.list.forEach(function(i){if(i.k!=="zone")return;var bx=i.bx;zb+=pg("",[Q(bx[0],bx[1],bx[2]),Q(bx[3],bx[1],bx[2]),Q(bx[3],bx[4],bx[2]),Q(bx[0],bx[4],bx[2])])});if(zb)out+='<g class="sc-zbase" aria-hidden="true">'+zb+'</g>'}
  S.list.forEach(function(i){
    var bx=i.bx,o=i.o,g,s;
    if(i.k==="zone"){var zc=Q(bx[0],bx[1],bx[2]),zg=i.label&&!i.zpin?zlab(i,u):null,lx=zg?(zg.tx+ox).toFixed(1):0,ly=zg?(zg.ty+oy).toFixed(1):0,la=zg?zg.a:"";
      if(zg)zl.push({i:i,x:zg.x+ox,y:zg.y+oy,w:zg.w,h:zg.h});
      out+=wrap(i,'<g class="sc-zone'+(o.tone?" "+o.tone:"")+'"'+ga(i)+'>'+pg("",[Q(bx[0],bx[1],bx[2]),Q(bx[3],bx[1],bx[2]),Q(bx[3],bx[4],bx[2]),Q(bx[0],bx[4],bx[2])])+(zg?'<text class="sc-cap" x="'+lx+'" y="'+ly+'" text-anchor="'+la+'">'+esc(i.label)+'</text>':'')+(i.zpin?'<rect class="sc-pinb" x="'+(zc[0]-7)+'" y="'+(zc[1]-8)+'" width="14" height="14"/><text class="sc-pint" x="'+zc[0]+'" y="'+(zc[1]+2.4)+'" text-anchor="middle">'+i.zpin+'</text>':'')+'</g>');return}
    if(i.k==="photo"){var o0=Q(bx[0],bx[1],bx[2]),pa=bx[3]-bx[0],pb=bx[4]-bx[1];out+=wrap(i,'<g class="sc-photo sc-i"'+st()+ga(i)+'><g transform="matrix('+ux.toFixed(3)+' '+uy.toFixed(3)+' '+(-ux).toFixed(3)+' '+uy.toFixed(3)+' '+o0[0]+' '+o0[1]+')"><image href="'+esc(i.href)+'" x="0" y="0" width="'+pa+'" height="'+pb+'" preserveAspectRatio="xMidYMid slice"/></g>'+pg("sc-wash",[Q(bx[0],bx[1],bx[2]),Q(bx[3],bx[1],bx[2]),Q(bx[3],bx[4],bx[2]),Q(bx[0],bx[4],bx[2])])+'</g>');return}
    if(i.k==="seg"){var pth=i.path,kind=pth.kind,A=pth.pts[i.s],B=pth.pts[i.s+1],a=Q(A[0],A[1],A[2]),c=Q(B[0],B[1],B[2]),id=uid+pth.seq,arrow=o.arrow==null?(kind==="sync"||kind==="async"||kind==="hot"):o.arrow;
      g='<g class="sc-path '+kind+'"'+ga(i)+'>';
      if(!pk[pth.seq]){pk[pth.seq]=1;left[pth.seq]=segN[pth.seq];if(o.packet&&mo)g+='<path class="sc-rail" id="'+id+'" d="M'+pth.pts.map(function(p){var q=Q(p[0],p[1],p[2]);return q[0]+" "+q[1]}).join("L")+'"/>'}
      g+='<path class="ln" d="M'+a[0]+" "+a[1]+"L"+c[0]+" "+c[1]+'"/>';
      if(i.s===0&&o.dot!==false&&kind!=="hot")g+='<circle class="sc-term" cx="'+a[0]+'" cy="'+a[1]+'" r="2"/>';
      if(i.last){if(kind==="blocked")g+='<path class="sc-x" d="M'+(c[0]-4)+" "+(c[1]-4)+'l8 8m0 -8l-8 8"/>';
        else if(arrow){var an=Math.atan2(c[1]-a[1],c[0]-a[0]);g+='<path class="sc-ah" d="M'+c[0]+" "+c[1]+"L"+(c[0]-7*Math.cos(an-.45)).toFixed(1)+" "+(c[1]-7*Math.sin(an-.45)).toFixed(1)+"L"+(c[0]-7*Math.cos(an+.45)).toFixed(1)+" "+(c[1]-7*Math.sin(an+.45)).toFixed(1)+'z"/>'}
        else if(o.dot!==false)g+='<circle class="sc-term" cx="'+c[0]+'" cy="'+c[1]+'" r="2"/>'}
      if(--left[pth.seq]===0&&o.packet){var n=o.packet===true?1:o.packet,du=o.dur||2.6;for(var q=0;q<n;q++)g+=mo?'<circle class="sc-pk" r="3"><animateMotion dur="'+du+'s" begin="'+(-q*du/n).toFixed(2)+'s" repeatCount="indefinite"><mpath href="#'+id+'"/></animateMotion></circle>':(q?'':'<circle class="sc-pk" r="3" cx="'+((a[0]+c[0])/2).toFixed(1)+'" cy="'+((a[1]+c[1])/2).toFixed(1)+'"/>')}
      out+=wrap(i,g+'</g>');return}
    if(i.k==="bot"){var m=o.s||1,x=i.x,y=i.y,z=i.z,fr=o.face!=="left",sh=Q(x,y,z),at=Q(x,y,z+1.12*m),ab=Q(x,y,z+1.42*m);
      var face=function(a0,a1,z0,z1){return fr?[Q(x+.3*m,y+a0*m,z+z1*m),Q(x+.3*m,y+a1*m,z+z1*m),Q(x+.3*m,y+a1*m,z+z0*m),Q(x+.3*m,y+a0*m,z+z0*m)]:[Q(x+a0*m,y+.24*m,z+z1*m),Q(x+a1*m,y+.24*m,z+z1*m),Q(x+a1*m,y+.24*m,z+z0*m),Q(x+a0*m,y+.24*m,z+z0*m)]};
      var armB=fr?box3(x-.08*m,y-.31*m,z+.28*m,.16*m,.11*m,.36*m):box3(x-.37*m,y-.08*m,z+.28*m,.11*m,.16*m,.36*m),armF=fr?box3(x-.08*m,y+.2*m,z+.28*m,.16*m,.11*m,.36*m):box3(x+.26*m,y-.08*m,z+.28*m,.11*m,.16*m,.36*m),
        chest=function(a0,a1,z0,z1){return fr?[Q(x+.26*m,y+a0*m,z+z1*m),Q(x+.26*m,y+a1*m,z+z1*m),Q(x+.26*m,y+a1*m,z+z0*m),Q(x+.26*m,y+a0*m,z+z0*m)]:[Q(x+a0*m,y+.2*m,z+z1*m),Q(x+a1*m,y+.2*m,z+z1*m),Q(x+a1*m,y+.2*m,z+z0*m),Q(x+a0*m,y+.2*m,z+z0*m)]};
      g='<ellipse class="sc-shadow" cx="'+sh[0]+'" cy="'+sh[1]+'" rx="'+(.66*m*ux).toFixed(1)+'" ry="'+(.66*m*uy).toFixed(1)+'"/><g class="sc-bob"'+st()+'><g class="sc-tile paper">'+box3(x-.2*m,y-.1*m,z,.15*m,.2*m,.24*m)+box3(x+.05*m,y-.1*m,z,.15*m,.2*m,.24*m)+armB+box3(x-.26*m,y-.2*m,z+.24*m,.52*m,.4*m,.42*m)+'</g>'+pg("sc-visor",chest(-.12,.12,.34,.56))+pg("sc-eye",chest(-.07,.0,.42,.5))+'<g class="sc-tile paper">'+armF+'</g>';
      if(o.carry)g+='<g class="sc-tile '+(o.carry===true?"signal":o.carry)+'">'+(fr?box3(x+.26*m,y-.14*m,z+.3*m,.24*m,.28*m,.2*m):box3(x-.14*m,y+.2*m,z+.3*m,.28*m,.24*m,.2*m))+'</g>';
      g+='<g class="sc-tile paper">'+box3(x-.3*m,y-.24*m,z+.7*m,.6*m,.48*m,.42*m)+'</g>'+pg("sc-visor",face(-.17,.17,.8,1.02))+pg("sc-eye",face(-.12,-.03,.86,.96))+pg("sc-eye",face(.03,.12,.86,.96))+'<path class="sc-ant" d="M'+at[0]+" "+at[1]+"L"+ab[0]+" "+ab[1]+'"/><circle class="sc-antd" cx="'+ab[0]+'" cy="'+ab[1]+'" r="'+Math.max(2.2,.085*u*m).toFixed(1)+'"/></g>';
      var wk="";if(o.walk&&mo){var w2=Q(o.walk[0],o.walk[1],z);wk='<animateMotion dur="'+(o.dur||7)+'s" repeatCount="indefinite" calcMode="linear" keyPoints="0;.5;.5;1;1" keyTimes="0;.42;.5;.92;1" path="M0 0L'+(w2[0]-sh[0]).toFixed(1)+" "+(w2[1]-sh[1]).toFixed(1)+'L0 0"/>'}
      out+=wrap(i,'<g'+ga(i)+'>'+wk+'<g class="sc-bot sc-i"'+st()+'>'+g+'</g></g>');return}
    if(i.k==="screen"){var sw2=bx[3]-bx[0],shh=bx[5]-bx[2],so=Q(bx[0],bx[4],bx[5]),bars=o.bars||[.35,.55,.45,.8,.6],hot=o.hot==null?3:o.hot,bw=(sw2-.5)/bars.length,ch=Math.max(shh*.4,shh-.75),cs='<rect class="sc-scr" x=".12" y=".12" width="'+(sw2-.24)+'" height="'+(shh-.24)+'"/><rect class="sc-scrh" x=".12" y=".12" width="'+(sw2-.24)+'" height=".2"/><path class="sc-scrl" d="M.3 .52h'+(sw2*.35).toFixed(2)+'"/>';
      bars.forEach(function(v,n){cs+='<rect class="sc-scrb'+(n===hot?" hot":"")+'" style="--i:'+n+'" x="'+(.25+n*bw+bw*.15).toFixed(2)+'" y="'+(shh-.2-ch*v).toFixed(2)+'" width="'+(bw*.7).toFixed(2)+'" height="'+(ch*v).toFixed(2)+'"/>'});
      out+=wrap(i,'<g class="sc-tile paper sc-i sc-screen"'+st()+ga(i)+'>'+box3(bx[0],bx[1],bx[2],sw2,.14,shh)+'<g transform="matrix('+ux.toFixed(3)+" "+uy.toFixed(3)+" 0 "+u.toFixed(3)+" "+so[0]+" "+so[1]+')">'+cs+'</g></g>');return}
    var t=o.tone||"paper",inner="";
    if(o.halo){/* a ring on the floor around the footprint, in the same isometric plane as the block: never a screen-space circle */var hm=Math.max(.22,.16*Math.min(bx[3]-bx[0],bx[4]-bx[1]));inner+=pg("sc-halo",[Q(bx[0]-hm,bx[1]-hm,bx[2]),Q(bx[3]+hm,bx[1]-hm,bx[2]),Q(bx[3]+hm,bx[4]+hm,bx[2]),Q(bx[0]-hm,bx[4]+hm,bx[2])])}
    if(o.title)inner+='<title>'+esc(o.title)+'</title>';
    if(i.k==="roof"){var rx=o.ridge!=="y",z0=bx[2],z1=bx[5],xm=(bx[0]+bx[3])/2,ym=(bx[1]+bx[4])/2,A1=Q(bx[0],bx[1],z0),B1=Q(bx[3],bx[1],z0),C1=Q(bx[3],bx[4],z0),D1=Q(bx[0],bx[4],z0),R0,R1;
      if(rx){R0=Q(bx[0],ym,z1);R1=Q(bx[3],ym,z1);if((bx[4]-bx[1])/2>z1-z0)inner+=pg("top roofp",[A1,B1,R1,R0]);inner+=pg("right roofp",[B1,C1,R1])+pg("left roofp",[D1,C1,R1,R0])}
      else{R0=Q(xm,bx[1],z1);R1=Q(xm,bx[4],z1);if((bx[3]-bx[0])/2>z1-z0)inner+=pg("top roofp",[A1,D1,R1,R0]);inner+=pg("left roofp",[D1,C1,R1])+pg("right roofp",[B1,C1,R1,R0])}}
    else{inner+=prism(planOf(i),bx[2],bx[5]);
      if(i.k==="cyl"&&o.bands){for(var bn=1;bn<o.bands;bn++){var zb=bx[2]+(bx[5]-bx[2])*bn/o.bands,e0=Q(i.cx-i.r*.7071,i.cy+i.r*.7071,zb),e1=Q(i.cx+i.r*.7071,i.cy-i.r*.7071,zb);inner+='<path class="m-l" d="M'+e0[0]+" "+e0[1]+"A"+(i.r*1.414*ux).toFixed(1)+" "+(i.r*1.414*uy).toFixed(1)+" 0 0 0 "+e1[0]+" "+e1[1]+'"/>'}}
      if(i.k==="tile")inner+=marks(i);inner+=topArt(i)}
    var cls="sc-tile "+t+(o.lift?" lift":"")+(o.hoist?" sc-hoist":o.float?" sc-float":""),mv="";
    if(o.move&&mo){var m0=Q(0,0,0),m1=Q(o.move[0],o.move[1],o.move[2]||0);mv='<animateMotion dur="'+(o.dur||7)+'s" repeatCount="indefinite" calcMode="spline" keySplines=".6 0 .2 1;0 0 1 1;.6 0 .2 1;0 0 1 1" keyPoints="0;.5;.5;1;1" keyTimes="0;.3;.5;.8;1" path="M0 0L'+(m1[0]-m0[0]).toFixed(1)+" "+(m1[1]-m0[1]).toFixed(1)+'L0 0"/>'}
    out+=wrap(i,'<g'+ga(i)+'>'+mv+'<g class="sc-i"'+st()+'><g class="'+cls+'"'+(o.seq!=null?' data-seq="'+o.seq+'"':'')+(o.float?' style="--f:'+o.float+'"':'')+'>'+inner+'</g></g></g>')});
  /* labels */
  var lbox=[];
  /* A leader starts on the outline of the block it names, never on the block's face or glyph:
     walk from the anchor toward the label end and stop where the line leaves the innermost hull. */
  var area=function(h){var a=0;for(var n=0,m=h.length-1;n<h.length;m=n++)a+=(h[m][0]+h[n][0])*(h[m][1]-h[n][1]);return Math.abs(a/2)},
    snap=function(A,E){var U=function(p){return[(p[0]-ox)/u,(p[1]-oy)/u]},hs=hulls.filter(function(h){return inPoly(U(A),h)});if(!hs.length)return A;
      var h=hs.sort(function(p,q){return area(p)-area(q)})[0],lo=0,hi=1,P=function(t){return[A[0]+(E[0]-A[0])*t,A[1]+(E[1]-A[1])*t]};
      var out1=function(h,t0){var lo=t0,hi=1;if(inPoly(U(E),h))return null;for(var k=0;k<24;k++){var mid=(lo+hi)/2;if(inPoly(U(P(mid)),h))lo=mid;else hi=mid}return hi};
      /* if the exit point lands on a neighbouring block of similar size (one standing in front), keep walking past it too; floors and slabs are much larger and stay put */
      var t=out1(h,0),lim=area(h)*4,n=0;if(t==null)return A;
      while(n++<4){var q=U(P(t)),nb=hulls.filter(function(g){return g!==h&&area(g)<lim&&inPoly(q,g)})[0];if(!nb)break;var t2=out1(nb,t);if(t2==null)break;t=t2;h=nb}
      var r=P(t);return[+r[0].toFixed(1),+r[1].toFixed(1)]};
  if(!icon)labels.forEach(function(i){var o=i.o,A=[+(i.ax+ox).toFixed(1),+(i.ay+oy).toFixed(1)],g='<g class="sc-'+i.k+(o.kind==="prompt"?" prompt":"")+' sc-i"'+st()+ga(i)+'>',x,y,ty,pr=o.kind==="prompt";
    if(i.pin){g+='<circle class="sc-pinb" cx="'+A[0]+'" cy="'+A[1]+'" r="9"/><text class="sc-pint" x="'+A[0]+'" y="'+(A[1]+3.2)+'" text-anchor="middle">'+i.pin+'</text>';out+=wrap(i,g+'</g>');return}
    if(i.band){x=(W-i.w)/2;y=i.band==="top"?pad+i.off:H-pad-band.bottom+12+i.off;if(!pr||o.lead){A=snap(A,[A[0],i.band==="top"?y+i.h:y]);g+='<path class="sc-lead" d="M'+A[0]+" "+A[1]+"L"+A[0]+" "+(i.band==="top"?y+i.h:y).toFixed(1)+'"/><circle class="sc-pin" cx="'+A[0]+'" cy="'+A[1]+'" r="2.5"/>'}}
    else{x=i.lx+ox;y=i.ly+oy;var ex2=i.dir>0?x:x+i.w,ey=y+(i.k==="call"?(o.sub?10:7):i.h/2);if(!pr||o.lead||!i.manual){var EE=[+(ex2-i.dir*(i.k==="call"?5:0)).toFixed(1),+ey.toFixed(1)];A=snap(A,EE);g+='<path class="sc-lead" d="M'+A[0]+" "+A[1]+"L"+EE[0]+" "+EE[1]+'"/><circle class="sc-pin" cx="'+A[0]+'" cy="'+A[1]+'" r="2.5"/>'}}
    lbox.push({i:i,x:x,y:y,w:i.w,h:i.h});
    if(i.k==="call"){var tx=(i.dir>0?x:x+i.w).toFixed(1),an=i.dir>0?"start":"end";g+='<text class="'+(o.cap?"sc-cap":"sc-lab")+'" x="'+tx+'" y="'+(y+12).toFixed(1)+'" text-anchor="'+an+'">'+esc(i.text)+'</text>'+(o.sub?'<text class="sc-sub" x="'+tx+'" y="'+(y+29).toFixed(1)+'" text-anchor="'+an+'">'+esc(o.sub)+'</text>':'')}
    else{ty=y+(pr?23:21);g+='<rect class="sc-box" rx="3" x="'+x.toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+i.w.toFixed(1)+'" height="'+i.h+'"/>';
      if(pr)g+='<text class="sc-q" x="'+(x+14).toFixed(1)+'" y="'+ty.toFixed(1)+'">'+esc(i.text)+'</text><rect class="sc-caret" x="'+(x+i.w-20).toFixed(1)+'" y="'+(y+10).toFixed(1)+'" width="7" height="16"/>';
      else g+='<rect class="sc-bar" x="'+(x+.5).toFixed(1)+'" y="'+(y+.5).toFixed(1)+'" width="3" height="'+(i.h-1)+'"/><text class="sc-h" x="'+(x+16).toFixed(1)+'" y="'+ty.toFixed(1)+'">'+esc(i.text)+'</text>'+(o.sub?'<text class="sc-sub" x="'+(x+16).toFixed(1)+'" y="'+(ty+17).toFixed(1)+'">'+esc(o.sub)+'</text>':'')+(o.note&&!i.band?'<text class="sc-note" x="'+(x+16).toFixed(1)+'" y="'+(ty+(o.sub?34:17)).toFixed(1)+'">'+esc(o.note)+'</text>':'')}
    out+=wrap(i,g+'</g>')});
  if(legend.length){var ly=H-pad-band.bottom-legH+18;out+='<g class="sc-legend">';legend.forEach(function(i,n){var y=ly+n*rowH;out+=(i.sq?'<rect class="sc-pinb" x="'+(pad+2)+'" y="'+(y-11)+'" width="14" height="14"/>':'<circle class="sc-pinb" cx="'+(pad+9)+'" cy="'+(y-4)+'" r="9"/>')+'<text class="sc-pint" x="'+(pad+9)+'" y="'+(y-.8)+'" text-anchor="middle">'+i.pin+'</text><text class="sc-lab" x="'+(pad+26)+'" y="'+y+'">'+esc(i.text)+(i.sub&&rowH===22?'<tspan class="sc-sub" dx="10">'+esc(i.sub)+'</tspan>':'')+'</text>'+(i.sub&&rowH===36?'<text class="sc-sub" x="'+(pad+26)+'" y="'+(y+15)+'">'+esc(i.sub)+'</text>':'')});out+='</g>'}
  this._L={u:u,W:W,H:H,ox:ox,oy:oy,compact:cmp,lbox:lbox,zl:zl,hulls:hulls,solids:solids,pen:S.pen,cycles:S.cycles,items:L.length,segs:L.filter(function(i){return i.k==="seg"}),labels:labels.length,rawLabels:labels,labeledZones:zones,pins:pins,skippedGlyphs:skippedGlyphs};
  return '<svg class="sc" viewBox="0 0 '+W+" "+H+'" width="'+W+'" height="'+H+'" role="img" aria-label="'+esc(opt.label||"Isometric scene")+'">'+out+'</svg>'};

/* ---------- audit: measure, then look ---------- */
/* Returns {problems:[], warnings:[], stats:{}}. A scene ships with problems at zero. */
P.audit=function(width,opt){var t0=Date.now();opt=opt||{};var icon=!!opt.icon;this.render(width||(icon?72:960),{motion:false,compact:icon?false:opt.compact,maxUnit:opt.maxUnit,icon:icon});
  var L=this._L,pr=[],wn=[],S=L.solids,i,j,name=function(s){return (s.o.title||s.o.mono||s.k)+"@"+[s.bx[0],s.bx[1],s.bx[2]].map(function(v){return +v.toFixed(2)}).join(",")};
  L.pen.forEach(function(p){var a=p[0],b=p[1];if(a.pri===4&&b.pri===4)pr.push("overlap: "+name(a)+" and "+name(b)+" occupy the same space");else if((a.k==="seg"||b.k==="seg")&&(a.pri===4||b.pri===4)){var s=a.k==="seg"?a:b,q=a.k==="seg"?b:a;pr.push("path through solid: a "+s.path.kind+" path passes through "+name(q))}});
  if(L.cycles)pr.push("depth order: "+L.cycles+" part(s) could not be ordered; split a long part or move it");
  S.forEach(function(s){var b=s.bx;if(b[2]<=E||s.o.float||s.o.hoist||s.o._leg)return;var ok=S.some(function(q){var c=q.bx;return q!==s&&Math.abs(c[5]-b[2])<.02&&c[0]<b[3]-E&&c[3]>b[0]+E&&c[1]<b[4]-E&&c[4]>b[1]+E});if(!ok)pr.push("unsupported: "+name(s)+" hangs in the air; stand it on something, give it legs, or mark it float")});
  var seen={};L.segs.forEach(function(s){var p=s.path;if(seen[p.seq]||p.o.free)return;seen[p.seq]=1;[p.pts[0],p.pts[p.pts.length-1]].forEach(function(pt,n){var hit=S.some(function(q){var c=q.bx,m=.09;return pt[0]>=c[0]-m&&pt[0]<=c[3]+m&&pt[1]>=c[1]-m&&pt[1]<=c[4]+m&&pt[2]>=c[2]-m&&pt[2]<=c[5]+m});if(!hit)pr.push("loose end: the "+(n?"end":"start")+" of a "+p.kind+" path at "+pt.join(",")+" lands on nothing")})});
  for(i=0;i<L.lbox.length;i++){var a=L.lbox[i];for(j=i+1;j<L.lbox.length;j++){var b=L.lbox[j];if(a.i.o.group&&b.i.o.group&&a.i.o.group!==b.i.o.group)continue;if(a.x<b.x+b.w&&b.x<a.x+a.w&&a.y<b.y+b.h&&b.y<a.y+a.h)pr.push('label clash: "'+a.i.text+'" and "'+b.i.text+'"')}
    if(a.i.k==="call"){var hit=0,gx,gy;for(gx=0;gx<=4&&!hit;gx++)for(gy=0;gy<=2&&!hit;gy++){var pt=[(a.x+a.w*gx/4-L.ox)/L.u,(a.y+a.h*gy/2-L.oy)/L.u];if(L.hulls.some(function(h){return inPoly(pt,h)}))hit=1}if(hit)pr.push('label on geometry: "'+a.i.text+'" sits on a block')}}
  L.zl.forEach(function(z){L.lbox.forEach(function(a){if(a.x<z.x+z.w&&z.x<a.x+a.w&&a.y<z.y+z.h&&z.y<a.y+a.h)pr.push('label clash: "'+a.i.text+'" and zone name "'+z.i.label+'"; move the zone name with at')})});
  L.zl.forEach(function(a){var hit=0,gx;for(gx=0;gx<=4&&!hit;gx++){var pt=[(a.x+a.w*gx/4-L.ox)/L.u,(a.y+a.h*(gx%2)-L.oy)/L.u];if(L.hulls.some(function(h){return inPoly(pt,h)}))hit=1}if(hit)pr.push('zone label covered: "'+a.i.label+'" sits behind a block; move it with at:"left", "right" or "front"')});
  if(icon){
    L.rawLabels.forEach(function(lb){pr.push('icon has labels: '+(lb.k==="call"?"callout":lb.k)+' "'+lb.text+'"')});
    L.labeledZones.forEach(function(z){pr.push('icon has labels: zone "'+z.label+'"')});
    if(L.pins)pr.push('icon has labels: '+L.pins+' pin(s)');
    L.skippedGlyphs.forEach(function(g){pr.push('glyph too small for icon: '+name(g.i)+' ('+g.px.toFixed(1)+'px < 16px)')});
  }
  var sig=S.filter(function(s){return s.o.tone==="signal"}).length,hot={};L.segs.forEach(function(s){if(s.path.kind==="hot")hot[s.path.seq]=1});hot=Object.keys(hot).length;
  if(sig>1)wn.push(sig+" signal blocks; the rule is one");if(hot>1)wn.push(hot+" live paths; the rule is one");
  if(L.labels>7)wn.push(L.labels+" labels; aim for five or fewer, seven at most");
  if(L.u<9&&!L.compact)wn.push("scale is "+L.u.toFixed(1)+"px per unit; tiles under 9px stop reading");
  if(L.items>600)wn.push(L.items+" parts; past 600 a phone starts to feel it");
  return {problems:pr,warnings:wn,stats:{parts:L.items,labels:L.labels,unit:+L.u.toFixed(1),width:L.W,height:L.H,compact:L.compact,ms:Date.now()-t0}}};

/* ---------- mounting ---------- */
/* Redraws from the element's width, plays the entrance once, pauses off screen, honors reduced motion.
   opt: label cycle(ms) onStep(step,el) after(el) maxUnit explode(px) compact
   Returns {replay(), pause(on), explode(on), destroy()}. Any page with a looping scene needs a control that calls pause. */
Scene.mount=function(el,build,opt){
  opt=opt||{};var rm=window.matchMedia("(prefers-reduced-motion: reduce)"),last=0,step=0,seen=true,held=false,apart=false,timer=null,io=null;
  function run(){var on=seen&&!held;el.classList.toggle("sc-off",!on);var v=el.querySelector("svg");if(v&&v.pauseAnimations){if(on)v.unpauseAnimations();else v.pauseAnimations()}}
  function seq(){var n=0;el.querySelectorAll("[data-seq]").forEach(function(t){var v=+t.getAttribute("data-seq");if(v>=n)n=v+1;t.classList.toggle("on",v===step)});return n}
  function draw(force){var w=Math.floor(el.clientWidth);if(!w||(w===last&&!force))return;var first=!last||force;last=w;var s=new Scene();build(s,w);el.classList.toggle("play",first&&!rm.matches);
    el.innerHTML=s.render(w,{compact:opt.compact!=null?opt.compact:(w<540?true:undefined),motion:!rm.matches,label:opt.label,maxUnit:opt.maxUnit,explode:opt.explode});
    el.firstChild.style.setProperty("--ex",apart?(opt.explode||0)+"px":"0px");seq();run();if(opt.onStep)opt.onStep(step,el);if(opt.after)opt.after(el)}
  var ro=new ResizeObserver(function(){draw()});ro.observe(el);draw();
  if(opt.cycle&&!rm.matches)timer=setInterval(function(){if(!seen||held)return;var n=seq();if(n)step=(step+1)%n;seq();if(opt.onStep)opt.onStep(step,el)},opt.cycle);
  if("IntersectionObserver" in window){io=new IntersectionObserver(function(e){seen=e[e.length-1].isIntersecting;run()},{rootMargin:"120px 0px"});io.observe(el)}
  return {replay:function(){draw(true)},pause:function(v){held=v==null?!held:!!v;run();return held},destroy:function(){ro.disconnect();if(io)io.disconnect();clearInterval(timer);el.innerHTML=""},explode:function(v){apart=v==null?!apart:!!v;var s=el.firstChild;if(s)s.style.setProperty("--ex",apart?(opt.explode||0)+"px":"0px");return apart}}};
/* Dim everything outside one group; pass null to clear. */
Scene.focus=function(el,group){el.querySelectorAll("[data-g]").forEach(function(n){n.classList.toggle("dim",group!=null&&n.getAttribute("data-g")!==group)})};
})();
