/* Recipes: small composites built from the kit. Call as KITS.house(s, ...). */
var KITS={
  house:function(s,x,y,z,a,b,h,o){o=o||{};var m=(o.marks||[]).slice();
    if(o.windows!==false){for(var n=0;n<Math.floor(a/1.3);n++)m.push({f:"left",r:[.45+n*1.3,h*.42,1.05+n*1.3,h*.78],t:"m-glass"})}
    s.tile(x,y,z,a,b,h,{marks:m,group:o.group,title:o.title});var ov=o.over==null?.12:o.over;s.roof(x-.12,y-.12,z+h,a+.12+ov,b+.24,o.roofH||1.2,{ridge:o.ridge||"x",tone:o.roof||"ink",group:o.group});return s},
  car:function(s,x,y,z,o){o=o||{};var mv=o.move,d=o.dur,t=o.tone||"tint",g=o.group;
    [[x-.02,y+.25],[x+1.02,y+.25],[x-.02,y+1.55],[x+1.02,y+1.55]].forEach(function(c){s.tile(c[0],c[1],z,.2,.5,.34,{tone:"ink",move:mv,dur:d,group:g})});
    s.tile(x,y,z+.34,1.2,2.3,.36,{r:.16,tone:t,move:mv,dur:d,group:g,marks:[{f:"left",d:[.25,.2],t:"m-sig"},{f:"left",d:[.95,.2],t:"m-sig"}]});
    s.tile(x+.1,y+.55,z+.7,1,1.2,.34,{r:.14,tone:"paper",move:mv,dur:d,group:g,marks:[{f:"left",r:[.12,.06,.88,.28],t:"m-glass"},{f:"right",r:[.12,.06,1.08,.28],t:"m-glass"}]});return s},
  table:function(s,x,y,z,r,o){o=o||{};s.cyl(x,y,z,.09,.5,{group:o.group});s.cyl(x,y,z+.5,r||.5,.08,{group:o.group,glyph:o.glyph});return s},
  tree:function(s,x,y,z){s.cyl(x,y,z,.1,.5);s.cyl(x,y,z+.5,.45,.5,{tone:"sunk",bands:2});s.cyl(x,y,z+1,.3,.4,{tone:"sunk"});return s}
};
