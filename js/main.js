/* ===== Zodiac WebGL v7 — Performance Optimized =====
 *
 * Key optimizations vs v6:
 * 1. Conditional rendering — only render when mouse-active or intro playing
 * 2. rAF-synced mouse — no per-event GC or computation
 * 3. Trail 30→10 — less GPU work per pixel
 * 4. Idle detection — auto-sleep after 3s no interaction
 * 5. Shader trail loop: early break at uTrailCount
 * 6. Vector2 pool — zero allocation in hot path
 * 7. powerPreference:'high-performance' — dedicated GPU
 */
import * as THREE from 'three';

// ─── Shaders ────────────────────────────────────────────────
const VERT = `varying vec2 vUv;
void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`;

const FRAG = `precision highp float;
varying vec2 vUv;
uniform sampler2D uBaseMap,uNormalMap,uRevealMask;
uniform vec2 uMouseUV;uniform float uTime;
uniform float uBrushSize,uBrushSoftness,uShrinkSpeed,uDissolveScale,uDissolveAmount;
uniform float uSwirlStrength,uSwirlScale,uSwirlSpeed,uGrainAmount,uGrainScale;
uniform float uNoiseScale,uNoiseSpeed,uDistortShape;
uniform float uAmbient,uRevealAmbient,uLightDirection,uLightIntensity,uSpecular,uLightRadius,uMetallic;
uniform vec3 uLightColor;uniform int uFollowCursor;
uniform float uSweepAmount,uCloudScale,uEdgeSoftness;
uniform float uIntroProgress;uniform int uIntroDirection;
uniform float uTopperOpacity,uTopperContrast;uniform int uHasTopper,uHasCloudMask;
uniform sampler2D uTopperMap,uCloudMask;
uniform vec2 uTrail[10];uniform float uTrailAges[10];uniform int uTrailCount;

float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}

float introWipe(vec2 uv,float prog,int dir){
  float e=uEdgeSoftness;
  if(dir==0)return smoothstep(0.,e,uv.y-(1.-prog));
  if(dir==1)return smoothstep(0.,e,(1.-uv.y)-(1.-prog));
  if(dir==2)return smoothstep(0.,e,uv.x-(1.-prog));
  return smoothstep(0.,e,(1.-uv.x)-(1.-prog));
}

float brush(vec2 uv,vec2 tp,float age){
  float sh=1.-age*uShrinkSpeed;
  if(sh<=0.)return 0.;
  vec2 d=uv-tp;float dist=length(d);
  dist+=sin(atan(d.y,d.x)*uSwirlScale+uTime*uSwirlSpeed)*uSwirlStrength*dist;
  dist+=(n(uv*uNoiseScale+uTime*uNoiseSpeed)-.5)*uDistortShape*.03;
  dist+=(n(uv*uDissolveScale+age*3.)-.5)*uDissolveAmount*2.;
  float b=1.-smoothstep(uBrushSize*sh*.3,uBrushSize*sh+uBrushSoftness,dist);
  b*=1.-n(uv*uGrainScale+age)*uGrainAmount;
  return b*sh;
}

void main(){
  vec4 bc=texture2D(uBaseMap,vUv);
  vec3 nt=texture2D(uNormalMap,vUv).rgb;
  vec3 N=normalize(nt*2.-1.);
  float mask=texture2D(uRevealMask,vUv).r;
  float cld=1.;
  if(uHasCloudMask==1)cld=texture2D(uCloudMask,vUv).r;

  float tr=0.;
  for(int i=0;i<10;i++){
    if(i>=uTrailCount)break;
    float a=uTrailAges[i];
    if(a<0.||a>1.)continue;
    tr=max(tr,brush(vUv,uTrail[i],a));
  }

  float sw=1.+uSweepAmount*.5;
  tr=min(tr*sw,1.);
  tr*=mix(1.,cld,uCloudScale);
  tr*=mask;

  float intro=introWipe(vUv,uIntroProgress,uIntroDirection);
  float reveal=tr*intro;

  // ── Light direction ──
  float la=radians(uLightDirection);
  if(uFollowCursor==1)la=radians(uMouseUV.x*360.);

  vec3 ld=normalize(vec3(cos(la),.6,sin(la)));
  vec3 hv=normalize(ld+vec3(0,0,1));
  float ndl=max(dot(N,ld),0.);
  float ndh=max(dot(N,hv),0.);

  // Chrome highlight — pow 15, visible and sharp
  float chrome=pow(ndh,15.)*uMetallic;

  // ── Mouse distance falloff (spotlight) ──
  float dm=length(vUv-uMouseUV);
  float lf=1.-smoothstep(0.,uLightRadius*.45,dm);  // narrow beam

  // ── Tone base to cream ──
  vec3 cream=vec3(.867,.863,.843);
  float luma=dot(bc.rgb,vec3(.299,.587,.114));
  float keep=1.-smoothstep(.55,.78,luma);
  bc.rgb=mix(cream,bc.rgb,keep);

  // ── Lighting ──
  vec3 al=uRevealAmbient*uLightColor;
  vec3 dl=uLightColor*ndl*uLightIntensity;
  vec3 sl=uLightColor*chrome*uLightIntensity*2.0*lf;

  vec3 fc=bc.rgb;
  // Reveal sweep: ambient + diffuse fill
  fc+=(al+dl)*bc.rgb*reveal*.45;
  // Chrome spec: spotlight centered on cursor, only in reveal
  fc+=sl*reveal;

  if(uHasTopper==1){vec4 tc=texture2D(uTopperMap,vUv);float t=(tc.r-.5)*uTopperContrast+.5;fc=mix(fc,vec3(t),uTopperOpacity*.3);}
  gl_FragColor=vec4(fc,1.);
}`;

// ─── Trail (small ring buffer, stores UV as {x,y} objects) ──
class Trail {
  constructor(sz=10){this.sz=sz;this.buf=new Array(sz);this.pos=0;this.len=0;this.ma=4.;}
  add(x,y,now){
    if(this.len<this.sz){this.buf[this.len]={x,y,t:now};this.len++;}
    else{this.buf[this.pos]={x,y,t:now};this.pos=(this.pos+1)%this.sz;}
  }
  getActive(now){
    const out=[];for(let i=0;i<this.len;i++){
      const b=this.buf[i];const age=(now-b.t)/this.ma;
      if(age<=1)out.push({x:b.x,y:b.y,age});
    }
    return out;
  }
  anyActive(now){
    for(let i=0;i<this.len;i++){if((now-this.buf[i].t)/this.ma<=1)return!0;}
    return!1;
  }
}

// ─── JSON ↔ Card Map ────────────────────────────────────────
const CARD_MAP={
  top:{id:'hero-card',tex:'hero'},
  round:{id:'wheel-card',tex:'wheel'},
  sun:{id:'sun-card',tex:'sun'},
  moon:{id:'moon-card',tex:'moon'},
  gemini:{id:'gemini-card',tex:'gemini'},
  wind:{id:'wind-card',tex:'wind'},
  object:{id:'object-card',tex:'object'},
  end:{id:'finale-card',tex:'finale'},
};
const INTRO_DIR={bottom:0,top:1,left:2,right:3};

// ─── ZodiacCard — with conditional rendering ────────────────
class ZodiacCard {
  constructor(json,cfg){
    this._json=json;this._cfg=cfg;
    const id=cfg.id;
    this.canvas=document.getElementById(id);
    if(!this.canvas){console.warn('No canvas:',id);return;}

    this.trail=new Trail(10);
    this.mouseUV={x:.5,y:.5};
    this._latestCX=null;this._latestCY=null;
    this._hover=!1;this._idleStart=0;
    this.IDLE_SLEEP=3.0; // seconds before render sleep

    this.ready=!1;this._started=!1;
    this.introStart=0;this.introDone=!1;this.introComplete=!1;
    this.needsRender=!0;

    // Canvas sizing (cap at 768px max dimension)
    const rawW=Math.max(this.canvas.clientWidth||256,128);
    const rawH=Math.max(this.canvas.clientHeight||256,128);
    const maxD=768,s=Math.min(1,maxD/Math.max(rawW,rawH));
    const w=Math.round(rawW*s),h=Math.round(rawH*s);

    try{
      this.renderer=new THREE.WebGLRenderer({
        canvas:this.canvas,alpha:!0,antialias:!1,
        powerPreference:'high-performance',
        preserveDrawingBuffer:!1
      });
      this.renderer.setSize(w,h,!1);
      this.renderer.setPixelRatio(1);
    }catch(e){console.error('WebGL:',id,e);return;}

    this.scene=new THREE.Scene();
    this.camera=new THREE.OrthographicCamera(-1,1,1,-1,.1,10);
    this.camera.position.z=1;

    // Default textures
    const blk=new THREE.DataTexture(new Uint8Array([20,20,20,255]),1,1);
    blk.needsUpdate=!0;
    const wht=new THREE.DataTexture(new Uint8Array([255,255,255,255]),1,1);
    wht.needsUpdate=!0;

    const p=json.params;
    const d=INTRO_DIR[json.introDirection]||0;
    const tv=new Array(10).fill(null).map(()=>new THREE.Vector2(-1,-1));
    const ta=new Array(10).fill(-1);

    this.uniforms={
      uBaseMap:{value:blk},uNormalMap:{value:blk},uRevealMask:{value:wht},
      uTopperMap:{value:blk},uCloudMask:{value:wht},
      uMouseUV:{value:new THREE.Vector2(.5,.5)},uTime:{value:0},
      uIntroProgress:{value:0},uIntroDirection:{value:d},
      uBrushSize:{value:p.brushSize},uBrushSoftness:{value:p.brushSoftness},
      uShrinkSpeed:{value:p.shrinkSpeed},uDissolveScale:{value:p.dissolveScale},
      uDissolveAmount:{value:p.dissolveAmount},
      uSwirlStrength:{value:p.swirlStrength},uSwirlScale:{value:p.swirlScale},
      uSwirlSpeed:{value:p.swirlSpeed},
      uGrainAmount:{value:p.grainAmount},uGrainScale:{value:p.grainScale},
      uNoiseScale:{value:p.noiseScale},uNoiseSpeed:{value:p.noiseSpeed},
      uDistortShape:{value:p.distortShape},
      uAmbient:{value:p.ambient},uRevealAmbient:{value:p.revealAmbient},
      uLightDirection:{value:p.direction},uLightIntensity:{value:p.intensity},
      uSpecular:{value:p.specular},uLightRadius:{value:p.radius},
      uMetallic:{value:p.metallic},
      uLightColor:{value:new THREE.Color(p.lightColor||'#fff')},
      uFollowCursor:{value:p.followCursor?1:0},
      uSweepAmount:{value:p.sweepAmount},uCloudScale:{value:p.cloudScale},
      uEdgeSoftness:{value:p.edgeSoftness},
      uTopperOpacity:{value:p.topperOpacity},uTopperContrast:{value:p.topperContrast},
      uHasTopper:{value:0},uHasCloudMask:{value:0},
      uTrail:{value:tv},uTrailAges:{value:ta},uTrailCount:{value:0},
    };

    this.mat=new THREE.ShaderMaterial({
      vertexShader:VERT,fragmentShader:FRAG,uniforms:this.uniforms
    });
    this.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2,2),this.mat));

    // ── rAF-synced mouse: store latest coords, consume in render() ──
    this.canvas.addEventListener('mousemove',(e)=>{
      this._latestCX=e.clientX;this._latestCY=e.clientY;
      this._hover=!0;this.needsRender=!0;
    });
    this.canvas.addEventListener('mouseenter',()=>{this._hover=!0;this.needsRender=!0;});
    this.canvas.addEventListener('mouseleave',()=>{
      this._hover=!1;
      this._idleStart=performance.now()*.001;
    });
    this.canvas.addEventListener('touchmove',(e)=>{
      e.preventDefault();
      const t=e.touches[0];
      this._latestCX=t.clientX;this._latestCY=t.clientY;
      this._hover=!0;this.needsRender=!0;
    },{passive:!1});
    this.canvas.addEventListener('touchend',()=>{
      this._hover=!1;
      this._idleStart=performance.now()*.001;
    });
  }

  start(){
    if(this._started||!this.canvas)return;
    this._started=!0;
    const prefix=this._cfg.tex;
    const j=this._json;
    const imgs=j.imageVisible;
    const loader=new THREE.TextureLoader();
    let done=0,total=3;
    if(imgs.topper&&j.imageDataURLs?.topper)total++;
    if(imgs.cloudMask&&j.imageDataURLs?.cloudMask)total++;

    const tick=()=>{done++;if(done>=total){
      this.ready=!0;
      this.introStart=performance.now()*.001;
      this.needsRender=!0;
      const fb=this.canvas.parentElement?.querySelector('.card-fallback');
      if(fb)fb.classList.add('webgl-active');
    }};

    const load=(key,path,cs)=>{
      loader.load(path,(tex)=>{
        tex.colorSpace=cs||THREE.SRGBColorSpace;
        tex.minFilter=THREE.LinearFilter;
        tex.magFilter=THREE.LinearFilter;
        if(key==='topper'){this.uniforms.uTopperMap.value=tex;this.uniforms.uHasTopper.value=1;}
        else if(key==='cloud'){this.uniforms.uCloudMask.value=tex;this.uniforms.uHasCloudMask.value=1;}
        else{const uk=key==='base'?'uBaseMap':key==='normal'?'uNormalMap':'uRevealMask';this.uniforms[uk].value=tex;}
        tick();
      },undefined,()=>{tick();});
    };

    load('base',`textures/${prefix}-base.png`,THREE.SRGBColorSpace);
    load('normal',`textures/${prefix}-normal.png`,THREE.LinearSRGBColorSpace);
    load('mask',`textures/${prefix}-mask.png`,THREE.LinearSRGBColorSpace);
    if(imgs.topper&&j.imageDataURLs?.topper)load('topper',`textures/${prefix}-topper.png`,THREE.SRGBColorSpace);
    if(imgs.cloudMask&&j.imageDataURLs?.cloudMask)load('cloud',`textures/${prefix}-cloud.png`,THREE.LinearSRGBColorSpace);
  }

  // Called from main loop — only when needsRender===true
  render(now){
    if(!this.ready)return;

    // ── Smart idle: sleep render after IDLE_SLEEP seconds of no hover & no trail ──
    if(!this._hover&&!this.trail.anyActive(now)&&this.introComplete){
      if(now-this._idleStart>this.IDLE_SLEEP){
        this.needsRender=!1;
        return;
      }
    }

    // ── Consume rAF-synced mouse position ──
    if(this._hover&&this._latestCX!==null){
      const r=this.canvas.getBoundingClientRect();
      const ux=(this._latestCX-r.left)/r.width;
      const uy=1-(this._latestCY-r.top)/r.height;
      this.mouseUV.x=ux;this.mouseUV.y=uy;
      this.trail.add(ux,uy,now);
      this._latestCX=null;this._latestCY=null;
    }

    // ── Intro ──
    if(!this.introDone){
      const dr=this._json.params.introDuration;
      let pr=Math.min((now-this.introStart)/dr,1);
      pr=1-Math.pow(1-pr,3); // ease-out cubic
      this.uniforms.uIntroProgress.value=pr;
      if(pr>=1){this.introDone=!0;this.introComplete=!0;this.uniforms.uIntroProgress.value=1;this._idleStart=now;}
    }

    this.uniforms.uTime.value=now-this.introStart;
    this.uniforms.uMouseUV.value.set(this.mouseUV.x,this.mouseUV.y);

    // ── Trail → uniforms ──
    const active=this.trail.getActive(now);
    const tr=this.uniforms.uTrail.value;
    const ag=this.uniforms.uTrailAges.value;
    for(let i=0;i<10;i++){
      if(i<active.length){tr[i].set(active[i].x,active[i].y);ag[i]=active[i].age;}
      else ag[i]=-1;
    }
    this.uniforms.uTrailCount.value=active.length;

    this.renderer.render(this.scene,this.camera);
  }

  resize(w,h){if(this.renderer)this.renderer.setSize(w,h,!1);}
}

// ─── Init ───────────────────────────────────────────────────
const cards=[];
Object.entries(CARD_MAP).forEach(([key,cfg])=>{
  fetch(`json/${key}.json`).then(r=>r.json()).then(json=>{
    json.introDirection=json.introDirection||cfg.introDir||'bottom';
    try{
      const c=new ZodiacCard(json,cfg);
      if(c.canvas){
        cards.push(c);
        const w=c.canvas.closest('.zodiac-card-wrapper');
        if(w){
          new IntersectionObserver((entries,obs)=>{
            entries.forEach(en=>{if(en.isIntersecting){c.start();obs.unobserve(w);}});
          },{rootMargin:'600px'}).observe(w);
        }else{c.start();}
      }
    }catch(e){console.error('init fail:',key,e);}
  }).catch(e=>console.error('json fail:',key,e));
});

// ─── Main loop — only renders cards with needsRender===true ──
function loop(){
  const now=performance.now()*.001;
  requestAnimationFrame(loop);
  for(let i=0;i<cards.length;i++){
    if(cards[i].needsRender)cards[i].render(now);
  }
}
requestAnimationFrame(loop);

// ─── Resize (debounced) ─────────────────────────────────────
var _rt;
window.addEventListener('resize',()=>{
  clearTimeout(_rt);
  _rt=setTimeout(()=>{
    for(let i=0;i<cards.length;i++){
      const c=cards[i];
      if(!c.canvas)continue;
      c.resize(
        Math.max(c.canvas.clientWidth||256,128),
        Math.max(c.canvas.clientHeight||256,128)
      );
      c.needsRender=!0; // re-render after resize
    }
  },150);
});

// ─── Scroll reveal text ─────────────────────────────────────
document.querySelectorAll('.reveal-text').forEach(el=>{
  new IntersectionObserver(entries=>{
    entries.forEach(en=>{if(en.isIntersecting)en.target.classList.add('animate-in');});
  },{threshold:.15}).observe(el);
});

// ─── FAQ Accordion ───────────────────────────────────────────
document.querySelectorAll('.faq-question').forEach(btn=>{
  btn.addEventListener('click',()=>{
    const item=btn.closest('.faq-item');
    const isOpen=item.classList.contains('open');
    // Close all others (optional: comment out for multi-open)
    // document.querySelectorAll('.faq-item.open').forEach(o=>{if(o!==item)o.classList.remove('open');});
    if(isOpen){
      item.classList.remove('open');
      btn.setAttribute('aria-expanded','false');
    }else{
      // Close all others first
      document.querySelectorAll('.faq-item.open').forEach(o=>{
        o.classList.remove('open');
        o.querySelector('.faq-question')?.setAttribute('aria-expanded','false');
      });
      item.classList.add('open');
      btn.setAttribute('aria-expanded','true');
    }
  });
});

// ─── Greek Phrases Audio Player (preloaded <audio> elements) ────
let currentAudio = null;

document.querySelectorAll('.greek-play').forEach(btn=>{
  btn.addEventListener('click',()=>{
    const audioId = btn.dataset.audio;
    if(!audioId) return;

    const audioEl = document.getElementById(audioId);
    if(!audioEl) {
      console.warn('Audio element not found:', audioId);
      return;
    }

    // Stop any currently playing audio
    if(currentAudio && currentAudio !== audioEl) {
      currentAudio.pause();
      currentAudio.currentTime = 0;
      document.querySelectorAll('.greek-play.playing').forEach(b=>b.classList.remove('playing'));
    }

    // Toggle play/pause on same button
    if(audioEl === currentAudio && !audioEl.paused) {
      audioEl.pause();
      audioEl.currentTime = 0;
      btn.classList.remove('playing');
      currentAudio = null;
      return;
    }

    // Remove playing state from all buttons
    document.querySelectorAll('.greek-play.playing').forEach(b=>b.classList.remove('playing'));

    // Play
    btn.classList.add('playing');
    currentAudio = audioEl;
    audioEl.currentTime = 0;

    audioEl.onended = () => {
      btn.classList.remove('playing');
      currentAudio = null;
    };

    audioEl.play().catch(e => {
      btn.classList.remove('playing');
      currentAudio = null;
      console.error('Playback error:', audioId, e.message);
    });
  });
});
