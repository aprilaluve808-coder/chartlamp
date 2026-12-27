const http=require('http'),fs=require('fs'),crypto=require('crypto');
const KEY=process.env.ANTHROPIC_API_KEY, ADMIN=process.env.ADMIN_PASSWORD;
const DB=(process.env.DATA_DIR||__dirname)+'/data.json';
const db=fs.existsSync(DB)?JSON.parse(fs.readFileSync(DB)):{users:{},licences:{}};
const save=()=>fs.writeFileSync(DB,JSON.stringify(db));
db.mentors||={}; db.signals||=[]; db.money||=[];
const sessions=new Map(), used=new Map();
const hash=(p,s)=>crypto.scryptSync(p,s,32).toString('hex');
const limit=(k,max,ms)=>{const n=Date.now(),a=(used.get(k)||[]).filter(t=>n-t<ms);a.push(n);used.set(k,a);return a.length<=max;};
const fail=(code,msg)=>{throw Object.assign(new Error(msg),{code});};
const active=k=>db.licences[k]?.active;
const files={'/':['index.html','text/html'],'/admin':['admin.html','text/html'],'/mentor':['mentor.html','text/html'],'/manifest.json':['manifest.json','application/manifest+json'],'/icon.svg':['icon.svg','image/svg+xml'],'/icon-192.png':['icon-192.png','image/png'],'/icon-512.png':['icon-512.png','image/png']};

async function scan(image,type){
  const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':KEY,'anthropic-version':'2023-06-01','content-type':'application/json'},
    body:JSON.stringify({model:'claude-sonnet-5-6',max_tokens:1500,messages:[{role:'user',content:[{type:'image',source:{type:'base64',media_type:type,data:image}},
    {type:'text',text:'For education only. Describe this trading chart in simple English: trend, candlestick patterns, support, resistance, and what would prove that reading wrong. Never say to buy or sell. If it is not a chart, say so.'}]}]})});
  const d=await r.json(); if(!r.ok) throw new Error(d.error?.message);
  return d.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
}

async function api(req,res,b){
  const ip=process.env.TRUST_PROXY?String(req.headers['x-forwarded-for']).split(',')[0].trim():req.socket.remoteAddress, path=req.url;
  if(path.startsWith('/admin/')){
    if(!limit('a'+ip,60,6e4)) fail(429,'Too many tries. Wait a minute.');
    if(!ADMIN||req.headers['x-admin']!==ADMIN) fail(401,'Wrong admin password.');
    const m=String(b.mentor||'').trim().toLowerCase();
    if(path==='/admin/create'){
      if(m&&db.mentors[m]?.status!=='approved') fail(400,'No approved mentor with that email.');
      db.licences['CS-'+crypto.randomBytes(9).toString('hex')]={active:true,note:String(b.note||''),mentor:m};
    }
    if(path==='/admin/toggle'&&db.licences[b.key]) db.licences[b.key].active=!db.licences[b.key].active;
    if(path==='/admin/mentor'&&Object.hasOwn(db.mentors,m)&&['approved','rejected','suspended'].includes(b.status)) db.mentors[m].status=b.status;
    if(path==='/admin/delete-user'&&Object.hasOwn(db.users,b.email)){
      db.licences[db.users[b.email].licence].active=false; delete db.users[b.email];
    }
    if(path==='/admin/money'){
      const cents=Math.round(Number(b.amount)*100), who=String(b.who||'').trim().slice(0,100);
      if(!(cents>0&&Number.isSafeInteger(cents))||!who||!['in','out'].includes(b.type)) fail(400,'Enter an amount above 0 and what it was for.');
      db.money.push({type:b.type,cents,who,time:Date.now()});
    }
    if(path==='/admin/subscribe'&&Object.hasOwn(db.mentors,m)&&db.mentors[m].status==='approved')
      db.mentors[m].paidUntil=Math.max(Date.now(),db.mentors[m].paidUntil||0)+30*864e5;
    save();
    return {money:db.money,licences:db.licences,users:Object.keys(db.users).map(e=>({email:e,licence:db.users[e].licence})),
      mentors:Object.entries(db.mentors).map(([email,x])=>({email,name:x.name,status:x.status,made:x.made||0,paidUntil:x.paidUntil||0}))};
  }
  if(path==='/apply'||path==='/mentor'){
    if(!limit('m'+ip,20,6e4)) fail(429,'Too many tries. Wait a minute.');
    const email=String(b.email||'').trim().toLowerCase(), pw=String(b.password||'');
    let x=Object.hasOwn(db.mentors,email)&&db.mentors[email];
    if(path==='/apply'){
      const name=String(b.name||'').trim().slice(0,60);
      if(!name||!email.includes('@')||pw.length<8) fail(400,'Enter your name, email and a password of 8+ characters.');
      if(x) fail(400,'You have already applied.');
      const salt=crypto.randomBytes(16).toString('hex');
      db.mentors[email]={name,salt,hash:hash(pw,salt),status:'pending'}; save(); return {message:'Application sent. Wait for approval.'};
    }
    if(!x||hash(pw,x.salt)!==x.hash) fail(401,'Wrong email or password.');
    if(x.status!=='approved') fail(403,'Your application is '+x.status+'.');
    const paid=(x.paidUntil||0)>Date.now();
    if(b.generate){
      if(!paid&&(x.made||0)>=20) fail(402,'Your 20 free keys are used. Pay your subscription to get more.');
      db.licences['CS-'+crypto.randomBytes(9).toString('hex')]={active:true,note:'mentor key',mentor:email};
      if(!paid) x.made=(x.made||0)+1; save();
    }
    const text=String(b.text||'').trim().slice(0,300);
    if(text){db.signals.push({mentor:email,name:x.name,text,time:Date.now()});db.signals=db.signals.slice(-500);save();}
    return {message:b.generate?'Key created.':text?'Signal sent.':'Logged in.',freeLeft:20-(x.made||0),paidUntil:paid?x.paidUntil:0,
      keys:Object.entries(db.licences).filter(([,l])=>l.mentor===email).map(([k,l])=>({key:k,owner:l.owner||'',active:l.active})).reverse(),students:Object.values(db.licences).filter(l=>l.mentor===email&&l.owner&&l.active).length,
      signals:db.signals.filter(g=>g.mentor===email).slice(-20).reverse()};
  }
  if(path==='/signup'||path==='/login'){
    if(!limit('l'+ip,10,6e4)) fail(429,'Too many tries. Wait a minute.');
    const email=String(b.email||'').trim().toLowerCase(), pw=String(b.password||'');
    if(path==='/signup'){
      if(!email.includes('@')||pw.length<8) fail(400,'Enter an email and a password of 8+ characters.');
      if(Object.hasOwn(db.users,email)) fail(400,'That email already has an account.');
      if(!active(b.licence)||db.licences[b.licence].owner) fail(400,'Licence key is invalid or already used.');
      const salt=crypto.randomBytes(16).toString('hex');
      db.users[email]={salt,hash:hash(pw,salt),licence:b.licence}; db.licences[b.licence].owner=email; save();
    }
    const u=Object.hasOwn(db.users,email)&&db.users[email];
    if(!u||hash(pw,u.salt)!==u.hash) fail(401,'Wrong email or password.');
    const t=crypto.randomBytes(24).toString('hex'); sessions.set(t,email);
    res.setHeader('set-cookie',`s=${t}; HttpOnly; SameSite=Strict; Path=/${req.headers['x-forwarded-proto']==='https'?'; Secure':''}`); return {ok:true};
  }
  const email=sessions.get(/(?:^|; )s=(\w+)/.exec(req.headers.cookie||'')?.[1]);
  const u=email&&db.users[email];
  if(!u) fail(401,'Log in first.');
  if(!active(u.licence)) fail(403,'Your licence is switched off.');
  if(path==='/scan'){
    if(!limit('s'+email,20,864e5)) fail(429,'Daily limit of 20 scans reached.');
    return {result:await scan(b.image,b.type)};
  }
  if(path==='/robot'){
    const r={fast:+b.fast,slow:+b.slow,lot:+b.lot,sl:+b.sl,tp:+b.tp};
    if(!(Number.isInteger(r.fast)&&Number.isInteger(r.slow)&&r.fast>=2&&r.slow>r.fast&&r.slow<=500&&r.lot>=0.01&&r.lot<=0.1&&r.sl>0&&r.tp>0)) fail(400,'Fast must be below slow, lot 0.01 to 0.1, stop loss and take profit above 0.');
    u.robot=r; save(); return {ok:true};
  }
  if(path==='/signals') return {signals:db.signals.filter(g=>g.mentor===db.licences[u.licence].mentor).slice(-20).reverse()};
  if(path==='/me') return {licence:u.licence,robot:u.robot};
  fail(404,'Not found.');
}

http.createServer((req,res)=>{
  const out=(c,o)=>{res.writeHead(c,{'content-type':'application/json'});res.end(JSON.stringify(o));};
  if(req.method==='GET'){
    if(req.url==='/ea'){
      const l=db.licences[req.headers['x-licence']], r=l?.active&&db.users[l.owner]?.robot;
      res.writeHead(r?200:401); return res.end(r?[r.fast,r.slow,r.lot,r.sl,r.tp].join(','):'');
    }
    const f=files[req.url]; if(!f) return out(404,{error:'Not found.'});
    res.writeHead(200,{'content-type':f[1]}); return res.end(fs.readFileSync(__dirname+'/'+f[0]));
  }
  let body='';
  req.on('data',c=>{body+=c;if(body.length>7e6)req.destroy();});
  req.on('end',async()=>{
    try{out(200,await api(req,res,JSON.parse(body||'{}')));}
    catch(e){if(!e.code)console.error(e.message);out(e.code||500,{error:e.code?e.message:'Something went wrong. Try again.'});}
  });
}).listen(process.env.PORT||3000,()=>console.log('Running'));
