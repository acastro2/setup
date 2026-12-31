/* Worked examples: the pressure-test scenes. Build with: node scripts/build.mjs references/examples.js --out /tmp/scenes
   Each entry: { title, note, label, build(s, GL), opt }. KITS comes from assets/recipes.js. */
var PAGE={title:"Scenes Pressure Test",bar:"scenes, pressure test",eyebrow:"Scenes 1.1",heading:"Eight scenes built to break the kit.",lead:"Work, blog and home subjects. Every card prints its own audit result bottom right."};
var SCENES={
platform:{title:"Governed agent platform",note:"26 parts, 12 paths, 7 labels placed by the kit",label:"Clients call a gateway, which checks policy and hands work to an agent runtime that reaches models and MCP servers",opt:{cycle:1500},
 build:function(s,GL){
  s.ground(7.5,6,12);
  s.zone(.3,.8,2.9,9.4,"Clients").zone(4.4,.6,11.8,9.4,"Governed platform",{tone:"signal",at:"left"}).zone(12.4,.8,14.9,9.4,"Models",{at:"right"}).zone(4.4,10.6,11.8,13.2,"MCP servers",{at:"left"});
  [["terminal",1.5],["message-square",4.4],["git-pull-request",7.3]].forEach(function(c){s.tile(1,c[1],0,1.2,1.2,.4,{glyph:GL[c[0]],r:.15})});
  s.path([[2.2,5,0],[5,5,0]],"wire",{packet:1,dur:2}).path([[2.2,2.1,0],[3.6,2.1,0],[3.6,4.7,0],[5,4.7,0]],"wire",{packet:1,dur:3.1}).path([[2.2,7.9,0],[3.6,7.9,0],[3.6,5.3,0],[5,5.3,0]],"wire",{packet:1,dur:3.7});
  s.tile(5,4.2,0,1.6,1.6,.6,{tone:"signal",glyph:GL["shield-check"],halo:true,r:.2});
  s.tile(7.6,1.4,0,1.4,1.4,.5,{glyph:GL["scale"],screws:true}).tile(7.6,4.2,0,1.6,1.6,1.3,{rack:3,rackHot:1,glyph:GL["bot"],vents:"right"}).tile(7.6,7.4,0,1.4,1.4,.5,{glyph:GL["wrench"],screws:true});
  s.path([[6.6,5,0],[7.6,5,0]],"hot").path([[5.8,4.2,0],[5.8,2.1,0],[7.6,2.1,0]],"sync").path([[8.4,5.8,0],[8.4,7.4,0]],"wire");
  s.cyl(10.8,2.1,0,.7,1.1,{bands:3,glyph:GL["database"]}).cyl(10.8,8.1,0,.7,.8,{bands:2,glyph:GL["scroll-text"]});
  s.path([[9.2,4.6,0],[10.8,4.6,0],[10.8,2.8,0]],"wire").path([[9.2,5.4,0],[10.8,5.4,0],[10.8,7.4,0]],"wire",{packet:1,dur:2.8});
  s.tile(13,1.4,0,1.3,1.3,1.6,{tone:"ink",rack:4,glyph:GL["brain"]}).tile(13,4.3,0,1.3,1.3,1.1,{tone:"ink",rack:3,glyph:GL["cpu"]}).tile(13,7.3,0,1.3,1.3,.8,{tone:"ghost",glyph:GL["sparkles"]});
  s.path([[9.2,5,0],[13,5,0]],"async",{packet:1,dur:2.2}).path([[11.9,5,0],[11.9,2,0],[13,2,0]],"async",{free:true}).path([[11.9,5,0],[11.9,9.1,0],[13.65,9.1,0],[13.65,8.6,0]],"blocked",{free:true});
  [5,6.8,8.6,10.4].forEach(function(x,n){s.tile(x,11.3,0,1.2,1.2,.9,{rack:2,seq:n,glyph:GL[["database","mail","git-branch","search"][n]]});s.path([[8.3,8.8,0],[8.3,10,0],[x+.6,10,0],[x+.6,11.3,0]],"wire",{packet:n%2?1:0,dur:3+n*.4})});
  s.screen(6.4,-1,0,3,2,{bars:[.3,.45,.4,.7,.55,.8],hot:5});
  s.callout(5.8,5,.6,"Gateway","left",{sub:"identity and quotas"}).callout(8.3,2.1,.5,"Policy engine","right",{sub:"allow, deny, redact"}).callout(8.4,5,1.3,"Agent runtime","right",{sub:"37 runs live"});
  s.callout(8.3,8.1,.5,"Tool registry","left").callout(10.8,2.1,1.1,"Memory","right").callout(10.8,8.1,.8,"Audit log","right",{sub:"every call"}).callout(7.9,-.9,2,"Traces and evals");
 }},
garage:{title:"The garage, from the phone",note:"Gable roofs, a car that drives, a door that opens",label:"A phone tells the hub to open the garage door as the car pulls in",opt:{},
 build:function(s,GL){
  s.ground(6,5,10).tile(0,0,0,12,9.4,.2,{r:.5,inset:.3,screws:true});
  KITS.house(s,1,1,.2,4.5,4,2.4,{roofH:1.3,over:0,marks:[{f:"right",r:[1.4,0,2.3,1.5],t:"m-ink"},{f:"right",d:[2.15,.7],t:"m-sig"}]});
  s.tile(5.5,1,.2,4,4,2.2,{marks:[{f:"left",r:[.45,0,3.55,1.75],t:"m-lit"},{f:"left",r:[.45,0,3.55,1.75],t:"m-paper",open:.14,dur:8},{f:"left",l:[.45,1.75,3.55,1.75]},{f:"right",r:[1.5,1.1,2.5,1.7],t:"m-glass"},{f:"left",d:[3.8,1.2],t:"m-sig"}]});
  s.roof(5.5,.88,2.4,4.12,4.24,1,{ridge:"y",tone:"ink"});
  s.tile(6,5.2,.2,3,4,.04,{tone:"sunk"});
  KITS.car(s,6.9,6.7,.24,{move:[0,-1.25,0],dur:8});
  s.tile(10.2,2,.2,.7,.7,.5,{tone:"signal",led:true,halo:true,r:.12,glyph:GL["wifi"]});
  s.path([[10.2,2.35,.2],[9.5,2.35,.2]],"wire",{packet:1,dur:1.6});
  s.tile(9.85,1.65,3.6,1.4,1.4,.45,{tone:"tint",glyph:GL["cloud"],float:.7,r:.25});
  s.path([[10.55,2.35,.7],[10.55,2.35,3.6]],"wire",{packet:2,dur:2.4,free:true});
  s.tile(10.3,6.4,.2,1,1.7,.12,{r:.22,tone:"ink",marks:[{f:"top",r:[.1,.14,.9,1.4],t:"m-glass"},{f:"top",d:[.5,1.55],t:"m-sig",rad:2.2}]});
  s.path([[10.8,6.4,.2],[10.8,2.7,.2]],"hot");
  KITS.tree(s,1,6.5,.2);KITS.tree(s,2.6,7.6,.2);KITS.tree(s,11.2,.9,.2);
  s.bot(4.6,6.6,.2,{face:"right"});
  s.callout(7.5,5,1.2,"Garage door","left",{sub:"opening"}).callout(10.55,2.35,.75,"Hub","right",{sub:"on the home network"}).callout(10.55,2.35,4.1,"Cloud","right").callout(10.8,8.1,.3,"Phone","right",{sub:"one tap"});
 }},
forge:{title:"The Forge",note:"A blog post moving through a workshop",label:"A draft moves along a belt from writing to voice check to art to publishing",opt:{cycle:1300},
 build:function(s,GL){
  s.ground(6,3,9).tile(0,0,0,12.4,6,.3,{r:.4,inset:.3,screws:true});
  s.tile(.8,3,.3,10.8,.9,.35,{tone:"sunk",marks:[{f:"left",l:[0,.17,10.8,.17]}]});
  [0,1,2,3,4,5].forEach(function(n){s.tile(1.1+n*1.8,3.2,.65,.5,.5,.12,{seq:n,move:[1.3,0,0],dur:5})});
  s.tile(.9,.9,.3,1.8,1,.6,{marks:[{f:"left",l:[.2,.4,1.6,.4]}]}).screen(1.1,1,.9,1.4,1.1,{bars:[.3,.6,.5,.8],hot:3}).bot(1.8,2.3,.3,{face:"left"});
  s.tile(4,.9,.3,1.6,1,.6).tile(4.2,1.05,.9,.7,.5,.1).tile(4.25,1.1,1,.7,.5,.1).tile(4.3,1.15,1.1,.7,.5,.1,{tone:"tint"}).bot(4.8,2.3,.3,{face:"left"});
  s.tile(6.9,.8,.3,1.4,1.2,.9,{glyph:GL["anvil"],tone:"ink",screws:true}).tile(7.25,1.1,1.2,.7,.6,.25,{tone:"signal",hoist:true});
  s.tile(9.6,.7,.3,1.5,1.5,1.6,{rack:4,rackHot:3,glyph:GL["rss"],vents:"right"}).bot(10.4,2.6,.3,{face:"left",carry:"tint"});
  s.tile(.9,4.5,.3,2.2,.9,.5,{glyph:GL["book-open"],gs:.5}).cyl(4.6,5,.3,.35,.7,{bands:2}).cyl(5.5,5,.3,.35,.5,{bands:2,tone:"tint"});
  s.callout(1.8,1.4,2,"Draft",null,{sub:"1,240 words"}).callout(4.8,1.4,1.2,"Voice check",null,{sub:"score 0.91"}).callout(7.6,1.4,1.45,"Art",null,{sub:"one image per post"}).callout(10.3,1.4,1.9,"Publish",null,{sub:"Tuesday 9:00"});
 }},
home:{title:"House, mid-renovation",note:"A cutaway plan with status tones",label:"Floor plan of a house with one room finished, one being painted and one planned",opt:{},
 build:function(s,GL){
  var w=.16,H=1.3;
  s.ground(5,4,9).tile(0,0,0,10.4,8.4,.2,{r:.2});
  s.tile(.2,.2,.2,10,w,H).tile(.2,.36,.2,w,7.84,H);
  s.tile(.36,4,.2,3.6,w,H*.8).tile(5.2,.36,.2,w,2.4,H*.8).tile(5.2,3.9,.2,w,1.6,H*.8).tile(5.36,4.6,.2,4.84,w,H*.8,{marks:[{f:"left",r:[1.6,0,2.5,.85],t:"m-ink"}]});
  s.zone(.5,.5,5,3.8,"",{z:.2,tone:"plain"}).zone(5.5,.5,10.1,4.5,"",{z:.2,tone:"signal"}).zone(.5,4.3,5,8,"",{z:.2,tone:"plain"});
  s.tile(.5,.5,.2,3.2,.7,.75,{tone:"ok",marks:[{f:"left",l:[1.1,0,1.1,.75]},{f:"left",l:[2.2,0,2.2,.75]}]}).tile(.5,1.2,.2,.7,2,.75,{tone:"ok"}).tile(.7,.6,.95,.6,.5,.1,{tone:"ink"}).cyl(2.9,.85,.95,.16,.12);KITS.table(s,3.3,2.6,.2,.6);s.cyl(2.4,2.6,.2,.2,.35).cyl(4.2,2.6,.2,.2,.35);
  s.tile(6,1,.2,2.4,.9,.45,{r:.2,tone:"tint"}).tile(6,.75,.2,2.4,.25,.8,{r:.1,tone:"tint"}).tile(6.4,2.6,.2,1.4,.8,.3,{r:.1});
  s.bot(9,3.2,.2,{face:"left",carry:"tint"}).tile(9.3,1,.2,.5,.5,.5).tile(9.2,1.6,.2,.3,.3,1.1,{tone:"signal",hoist:true});
  s.tile(.6,5.2,.2,1.5,.9,.4,{tone:"ghost",r:.3}).cyl(1.2,7.2,.2,.3,.5,{tone:"ghost"}).tile(3.4,4.4,.2,1.2,.5,.6,{tone:"ghost"});
  s.tile(6.2,5.2,.2,2.2,2.4,.35,{r:.15}).tile(6.2,5.2,.55,2.2,.6,.14,{tone:"sunk",r:.1}).tile(9.2,5.2,.2,.8,1.6,.6,{screws:true}).screen(9.25,5.9,.8,.7,.6,{bars:[.4,.7,.5],hot:1});
  s.callout(2,.9,.95,"Kitchen","left",{sub:"done"}).callout(7.8,2.6,.3,"Living room","right",{sub:"painting, coat 2 of 2"}).callout(2.4,6.2,.2,"Bathroom","left",{sub:"planned"}).callout(7.6,6.6,.55,"Bedroom","right",{sub:"done"});
 }},
coffee:{title:"Coffee shop",note:"Round parts: tables, cups, tanks and an espresso machine",label:"A small coffee shop with a counter, an espresso machine, three tables and a barista",opt:{cycle:1200},
 build:function(s,GL){
  s.ground(4.5,3.5,8).tile(0,0,0,9.4,7.4,.2,{r:.3,inset:.25});
  s.tile(.2,.2,.2,9,.16,1.5,{marks:[{f:"left",r:[5.6,.5,8.4,1.3],t:"m-ink"},{f:"left",l:[5.9,1.05,7.6,1.05],t:"m-sig"},{f:"left",l:[5.9,.8,8,.8]}]}).tile(.2,.36,.2,.16,6.84,1.5,{marks:[{f:"right",r:[2,.5,3.4,1.25],t:"m-glass"},{f:"right",r:[4.2,.5,5.6,1.25],t:"m-glass"}]});
  s.tile(1,2,.2,5.2,.9,.9,{marks:[{f:"left",l:[1.3,0,1.3,.9]},{f:"left",l:[2.6,0,2.6,.9]},{f:"left",l:[3.9,0,3.9,.9]}],inset:.12}).tile(5.3,.5,.2,.9,1.5,.9);
  s.tile(1.3,2.1,1.1,1.3,.65,.7,{tone:"ink",r:.1,vents:"right",marks:[{f:"left",r:[.15,.38,1.15,.6],t:"m-sunk"},{f:"left",d:[.3,.2],t:"m-sig"},{f:"left",d:[.65,.2]},{f:"left",d:[1,.2]}]}).cyl(1.6,2.42,1.8,.14,.16).cyl(2.3,2.42,1.8,.14,.16);
  s.cyl(3.1,2.45,1.1,.22,.5,{bands:2}).cyl(3.1,2.45,1.6,.3,.3,{tone:"tint"});
  [0,1,2,3].forEach(function(n){s.cyl(3.7+n*.38,2.6,1.1,.13,.2,{seq:n})});
  s.tile(5.05,2.1,1.1,.9,.65,.5,{r:.12,marks:[{f:"left",r:[.08,.08,.82,.42],t:"m-glass"}]});
  s.bot(2.4,1.2,.2,{face:"right"}).bot(4.4,3.9,.2,{face:"left",carry:"paper",walk:[4.4,5.6],dur:6});
  KITS.table(s,2,5.2,.2,.55);s.cyl(1.1,5.2,.2,.2,.35).cyl(2.9,5.2,.2,.2,.35).cyl(2,5.2,.78,.1,.14,{tone:"tint"});
  KITS.table(s,6.3,4.2,.2,.55);s.cyl(5.4,4.2,.2,.2,.35).cyl(7.2,4.2,.2,.2,.35);
  KITS.table(s,7.6,6.2,.2,.55);s.cyl(6.7,6.2,.2,.2,.35).cyl(8.5,6.2,.2,.2,.35);s.bot(7.6,5.3,.2,{face:"left",s:.9});
  s.tile(8.2,.5,.2,.8,.5,1.2,{tone:"signal",marks:[{f:"left",r:[.1,.6,.7,1.05],t:"m-glass"}]});
  s.callout(1.95,2.4,1.9,"Espresso","left",{sub:"two groups"}).callout(4.5,2.6,1.3,"Pickup",null,{sub:"4 in the queue"}).callout(8.6,.75,1.4,"Roaster","right",{sub:"batch 12"});
 }},
skyline:{title:"Cluster at night shift",note:"121 racks of different heights, two bridges, agents on the roofs",label:"A dense field of server racks of different heights with two bridges between tall racks",opt:{cycle:900,maxUnit:30},
 build:function(s,GL){
  var seed=7,r=function(){seed=(seed*16807)%2147483647;return seed/2147483647},hs={},c,q;
  for(q=0;q<11;q++)for(c=0;c<11;c++)hs[c+","+q]=+(0.5+Math.floor(r()*6)*.4).toFixed(2);
  [2,7].forEach(function(c2){hs[c2+",3"]=2.9});[4,9].forEach(function(c2){hs[c2+",8"]=2.5});
  for(c=3;c<7;c++)hs[c+",3"]=Math.min(hs[c+",3"],2.1);for(c=5;c<9;c++)hs[c+",8"]=Math.min(hs[c+",8"],1.7);
  s.ground(6.5,6.5,11).tile(-.4,-.4,0,13.9,13.9,.2,{r:.4});
  for(q=0;q<11;q++)for(c=0;c<11;c++){var h=hs[c+","+q],hot=(c===6&&q===5);s.tile(c*1.2,q*1.2,.2,.9,.9,h,{rack:Math.max(1,Math.round(h/.4)),rackHot:(c*3+q)%4===0?0:-1,tone:hot?"signal":(c+q*2)%9===0?"tint":"paper",seq:(c+q)%7===3?(c*5+q)%6:null,vents:h>1.6?"right":null})}
  s.tile(2*1.2+.2,3*1.2+.3,3.1,5*1.2+.5,.3,.12,{tone:"ink"}).tile(4*1.2+.2,8*1.2+.3,2.7,5*1.2+.5,.3,.12,{tone:"ink"});
  s.bot(2*1.2+.45,3*1.2+.45,3.22,{s:.7,face:"left"}).bot(9*1.2+.45,8*1.2+.45,2.82,{s:.7,face:"left",carry:true});
  s.path([[2*1.2+.9,3*1.2+.45,3.22],[7*1.2,3*1.2+.45,3.22]],"hot");
  s.callout(6*1.2+.45,5*1.2+.45,.2+hs["6,5"],"Hot rack","right",{sub:"node pool gpu-a"}).callout(4.8,3.9,3.3,"Bridge","left",{sub:"cross-zone link"});
 }},
stack:{title:"The platform, taken apart",note:"Plates on pillars; press the button to lift them",label:"Three plates on pillars: runtime, policy engine and skills",opt:{cycle:1400,explode:46},
 build:function(s,GL){
  s.ground(3,3,8).tile(-.3,-.3,0,6.6,6.6,.25,{r:.5,inset:.3,screws:true});
  s.tile(0,0,.25,6,6,.3,{tone:"tint",r:.3,lv:0});
  var hot={};["1,2","4,1","6,5","2,6","5,3","3,4"].forEach(function(k){hot[k]="tint"});
  s.grid(.5,.5,.55,7,7,{size:.42,gap:.33,h:.28,hot:hot,lv:0});
  s.tile(0,0,1.7,6,6,.3,{legs:.55,r:.3,inset:.6,screws:true,lv:1}).zone(1.3,1.3,4.7,4.7,"",{z:2,tone:"signal",lv:1});
  s.tile(0,0,3.1,6,6,.3,{legs:2,r:.3,screws:true,lv:2});
  var g=["shield-check","workflow","bot","search","brain","chart-column","lock","zap","box"],n=0;
  for(var r=0;r<3;r++)for(var c=0;c<3;c++){s.tile(.55+c*1.8,.55+r*1.8,3.4,1.3,1.3,.3,{glyph:GL[g[n]],seq:[4,1,6,3,0,7,2,5,8][n],r:.18,lv:2});n++}
  s.callout(0,6,3.25,"Skills","left",{cap:true,lv:2}).callout(0,6,1.85,"Policy engine","left",{cap:true,lv:1}).callout(0,6,.4,"Runtime","left",{cap:true,lv:0}).callout(6,6,.12,"Base","right",{cap:true});
 }},
stress:{title:"Stress: 900 tiles, 40 paths",note:"How far it goes before it hurts",label:"A 30 by 30 field of tiles with paths, used to measure render time",opt:{maxUnit:18,cycle:700},
 build:function(s,GL){
  var seed=3,r=function(){seed=(seed*16807)%2147483647;return seed/2147483647},c,q;
  for(q=0;q<30;q++)for(c=0;c<30;c++){var v=r();s.tile(c*1.1,q*1.1,0,.8,.8,.2+Math.floor(v*4)*.25,{tone:v>.985?"signal":v>.9?"tint":v<.04?"ink":"paper",seq:v>.6&&v<.66?Math.floor(r()*8):null})}
  for(c=0;c<20;c++){var x=.9+Math.floor(r()*29)*1.1+.05;s.path([[x,-.6,0],[x,32.9,0]],"wire",{packet:c%4===0?1:0,dur:6+c%5,free:true,dot:false})}
  for(c=0;c<20;c++){var y=.9+Math.floor(r()*29)*1.1+.05;s.path([[-.6,y,0],[32.9,y,0]],"wire",{packet:c%4===0?1:0,dur:7+c%5,free:true,dot:false})}
 }}
};
