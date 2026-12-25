// Graph API only. No tabs, conversations UI, message text or write calls.
const MessengerSync = (() => {
  const alarm="adsMessengerApi", prefix="orders.api.", minute=60000;
  const cfgKey=a=>prefix+"config."+a, stateKey=a=>prefix+"state."+a;
  const read=async k=>(await chrome.storage.local.get([k]))[k];
  const put=(k,v)=>chrome.storage.local.set({[k]:v});
  const fresh=()=>({cursor:"",checked:0,orders:0,matched:0,skipped:0,due:0,started:Date.now()});
  const numeric=s=>typeof s==="string" && /^\d{1,25}$/.test(s);
  let busy=false, tokenCache;
  const statusOf=labels=>{
    const names=labels.map(l=>String(l.page_label_name||l.name||"").normalize("NFC").trim().toLowerCase());
    if(names.some(n=>["đã thanh toán","paid"].includes(n))) return "Đã thanh toán";
    if(names.some(n=>["đã đặt hàng","ordered","order placed"].includes(n))) return "Đã đặt hàng";
    return "";
  };
  const failure=(text,minutes=60)=>Object.assign(Error(text),{safe:true,minutes});
  async function get(settings,path,params,reason){
    try {
      return await graphRequest(settings,graphUrl(settings,path,params),"messenger_read",{}, {retry:false,beforeAttempt(){}});
    } catch(e) {
      if ([4,17,32,613,80001,80006].includes(e.code)||e.httpStatus===429)
        throw failure("Meta giới hạn lượt đọc. Sẽ tiếp tục từ trang đang quét sau 1 giờ.");
      if(e.kind==="token") tokenCache=null;
      const error=failure(reason+(e.code?" (Meta "+e.code+(e.subcode?"/"+e.subcode:"")+")":""), e.code?60:5);
      error.code=e.code;
      error.subcode=e.subcode;
      throw error;
    }
  }
  async function pageSettings(settings,cfg){
    if(tokenCache?.key===cfg.id && tokenCache.until>Date.now() && tokenCache.source===settings.accessToken)
      return {...settings,accessToken:tokenCache.token};
    const reason="Cần Page Access Token có quyền pages_messaging cho đúng Page. Kiểm tra quyền quản lý tin nhắn.";
    const accessToken=cfg.token || (await get(settings,cfg.page,{fields:"id,access_token"},reason)).access_token;
    if(!accessToken)throw failure(reason);
    const page={...settings,accessToken};
    if((await get(page,"me",{fields:"id"},reason)).id!==cfg.page)throw failure("Page ID không khớp với Page Access Token.");
    tokenCache={key:cfg.id,source:settings.accessToken,token:accessToken,until:Date.now()+30*minute};
    return page;
  }
  // Store cursors only. Meta's paging.next can contain a token.
  function after(payload,previous){
    if(!payload.paging?.next)return "";
    const next=payload.paging.cursors?.after || new URL(payload.paging.next).searchParams.get("after");
    if(!next || next===previous)throw failure("Meta không trả con trỏ trang hợp lệ. Hãy quét lại từ đầu.");
    return next;
  }
  const labelError="Không đọc được custom_labels. Kiểm tra quyền Messenger và nhãn mà Page API hỗ trợ.";
  async function getLabels(page,person,expanded) {
    let payload=expanded, cursor="", labels=[];
    do{
      if(!payload)payload=await get(page,person.id+"/custom_labels",cursor?{after:cursor}:{},labelError);
      if(!Array.isArray(payload.data))throw failure(labelError);
      labels.push(...payload.data);
      cursor=after(payload,cursor);
      payload=null;
    }while(cursor);
    return labels;
  }
  async function labelNames(page,cfg){
    const names=new Map();
    let cursor="";
    do{
      const response=await get(page,cfg.page+"/custom_labels",{fields:"id,page_label_name",limit:"100",...(cursor?{after:cursor}:{})},labelError);
      if(!Array.isArray(response.data))throw failure(labelError);
      for(const label of response.data)if(label.id)names.set(label.id,label.page_label_name||label.name);
      cursor=after(response,cursor);
    }while(cursor);
    return names;
  }
  async function readPage(page,cfg,state){
    const problem="Không đọc được hội thoại Messenger. Kiểm tra Page Access Token, pages_messaging và quyền Page.";
    if(parseInt(page.apiVersion.slice(1),10)>=26)state.single=true;
    const args={platform:"messenger",fields:"id,participants{id,name}",limit:state.single?"10":"40"};
    if(state.cursor)args.after=state.cursor;
    const result=await get(page,cfg.page+"/conversations",args,problem);
    if(!Array.isArray(result.data))throw failure(problem);
    state.probe={received:result.data.length,named:0,read:0,denied:0};
    const people=new Map();
    let skipped=0;
    for(const thread of result.data){
      const users=thread.participants?.data?.filter(p=>p.id!==cfg.page && numeric(p.id))||[];
      if(users.length!==1){skipped++;continue;}
      people.set(users[0].id,users[0]);
    }
    state.probe.named=[...people.values()].filter(person=>person.name?.trim()).length;
    let expanded={};
    if(!state.single && people.size){
      try {
        expanded=await get(page,"",{ids:[...people.keys()].join(","),fields:"custom_labels.limit(100)"},labelError);
        if(![...people.keys()].some(k=>expanded[k]?.custom_labels?.data))state.single=true;
      }catch(e){
        if(![100,803,12].includes(e.code))throw e;
        state.single=true;
      }
    }
    const contacts=[];
    let failures=0,dictionary,lastDenied;
    if(!state.cursor && !state.catalog){
      try{
        dictionary=await labelNames(page,cfg);
        state.catalog={total:dictionary.size,purchase:[...dictionary.values()].filter(name=>statusOf([{name}])).length};
      }catch(e){
        if(!e.code)throw e;
        state.catalog={error:e.code};
      }
    }
    for(const person of people.values()){
      let labels;
      try{labels=await getLabels(page,person,expanded[person.id]?.custom_labels);}
      catch(e){
        if(e.code!==100)throw e;
        lastDenied=e;
        state.probe.denied=++failures;
        if(failures>=10 && !state.probe.read)throw e;
        skipped++;continue;
      }
      state.probe.read++;
      if(labels.some(l=>l.id && !l.name && !l.page_label_name)){
        dictionary ||= await labelNames(page,cfg);
        labels=labels.map(l=>l.name||l.page_label_name?l:{...l,name:dictionary.get(l.id)});
      }
      const status=statusOf(labels);
      if(labels.some(l=>!l.name && !l.page_label_name))state.unnamed=true;
      let name;
      try{name=orderString(person.name,page);}
      catch{if(status)skipped++;continue;}
      contacts.push({key:cfg.page+"/"+person.id,name,status});
    }
    if(people.size && failures===people.size)throw lastDenied;
    return {contacts,skipped,checked:result.data.length,cursor:after(result,state.cursor)};
  }

  // Optional singly-owned webhook worker returns only verified referral IDs.
  // No list of customers is sent from Chrome to the worker.
  async function referrals(cfg,account){
    if(!cfg.host)return {};
    const key=prefix+"refs."+account+"."+cfg.page;
    const cache=await read(key)||{};
    if(cache.host===cfg.host && cache.until>Date.now())return cache.map;
    const map={};
    let cursor="";
    do{
      const url=new URL("/referrals",cfg.host);
      if(cursor)url.searchParams.set("after",cursor);
      const response=await fetch(url,{headers:{Authorization:"Bearer "+cfg.key},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw Error();
      const data=await response.json();
      if(data.page!==cfg.page || !Array.isArray(data.rows))throw Error();
      for(const row of data.rows){
        if(!numeric(row.psid)||!numeric(row.ad_id))continue;
        if(map[row.psid] && map[row.psid]!==row.ad_id)map[row.psid]="ambiguous";
        else map[row.psid]=row.ad_id;
      }
      if(data.next && (!numeric(data.next)||data.next===cursor))throw Error();
      cursor=data.next;
    }while(cursor);
    await put(key,{map,host:cfg.host,until:Date.now()+10*minute});
    return map;
  }
  async function merge(settings,cfg,batch,state){
    const account=settings.adAccountId;
    const old=new Map((await inboxList(account)).map(x=>[x.key,x]));
    const ads=new Map();
    let sources={};
    if(cfg.host && batch.contacts.some(x=>x.status)){
      try {sources=await referrals(cfg,account);state.webhookError=false;}
      catch{state.webhookError=true;}
    }
    const changes=[];
    for(const person of batch.contacts){
      const prior=old.get(person.key);
      if(!person.status){
        // Missing labels can also mean a change in Meta visibility. Never erase verified older entries.
        continue;
      }
      if(!batch.recent)state.orders++;
      if(prior?.dismissed)continue;
      const ad=sources[person.key.split("/")[1]];
      const lead={...person,api:true,at:Date.now()};
      if(ad==="ambiguous") lead.match="Nhiều quảng cáo · Chọn campaign";
      else if(prior?.match==="Khớp ID quảng cáo" && (!ad || ad===prior.adId))
        Object.assign(lead,{campaignId:prior.campaignId,adId:prior.adId,adName:prior.adName,match:prior.match});
      else if(ad){
        if(!ads.has(ad)){
          try{ads.set(ad,await identifyOrderAd(settings,{adId:ad}));}
          catch{ads.set(ad,{match:"Chưa tra được quảng cáo"});}
        }
        Object.assign(lead,ads.get(ad));
      }
      if(lead.campaignId && !batch.recent)state.matched++;
      changes.push(lead);
    }
    state.checked+=batch.checked;
    state.skipped+=batch.skipped;
    state.cursor=batch.cursor;
    state.at=Date.now();
    state.error="";
    state.done=!state.cursor;
    state.due=state.at+(state.done?15:1)*minute;
    await orderSerial(async()=>{
      if((await read(cfgKey(account)))?.id!==cfg.id || (await getStore()).settings.adAccountId!==account)return;
      const patch={[stateKey(account)]:state};
      if(changes.length){
        const list=new Map((await inboxList(account)).map(x=>[x.key,x]));
        for(const lead of changes){
          if(list.get(lead.key)?.dismissed)continue;
          list.set(lead.key,lead);
        }
        patch[orderQueueKey(account)]=[...list.values()].sort((a,b)=>b.at-a.at);
      }
      await chrome.storage.local.set(patch);
    });
  }

  async function run(force=false){
    if(busy)return;
    busy=true;
    try{
      const {settings}=await getStore();
      const a=settings.adAccountId;
      const cfg=await read(cfgKey(a));
      if(!cfg)return;
      let state=await read(stateKey(a))||fresh();
      if(!force && state.due>Date.now())return;
      if(state.done && Date.now()-state.started>=1440*minute)state=fresh();
      const recent=state.done || Date.now()-(state.recent||state.started)>=15*minute;
      const next={...state};
      const scan=recent?{...state,cursor:""}:next;
      delete scan.probe;
      try{
        const page=await pageSettings(settings,cfg);
        const batch=await readPage(page,cfg,scan);
        if(recent){
          next.probe=scan.probe;
          next.catalog=scan.catalog;
          next.recent=Date.now();
          next.lastRecent=batch.contacts.filter(p=>p.status).length;
          batch.cursor=state.cursor;
          batch.checked=batch.skipped=0;
          batch.recent=true;
        }
        await merge(settings,cfg,batch,next);
      }catch(e){
        if((await read(cfgKey(a)))?.id!==cfg.id)return;
        state.probe=scan.probe||null;
        state.catalog=scan.catalog||null;
        state.error=e.safe?e.message:"Lỗi khi đọc API hoặc lưu dữ liệu. Kiểm tra kết nối và bộ nhớ Chrome.";
        state.at=Date.now();
        state.due=state.at+(e.minutes||5)*minute;
        await put(stateKey(a),state);
      }
    }finally{busy=false;}
  }
  async function configure(a,page,token="",host="",key=""){
    if(!numeric(page))throw Error("Nhập Page ID dạng số.");
    if(host && (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(host)||key.length<32))
      throw Error("Kiểm tra địa chỉ Worker và khóa đọc (tối thiểu 32 ký tự).");
    tokenCache=null;
    await chrome.storage.local.set({[cfgKey(a)]:{id:crypto.randomUUID(),page,token,host,key:host?key:""},[stateKey(a)]:fresh()});
    await chrome.alarms.create(alarm,{periodInMinutes:1});
  }
  async function init(){
    const {settings}=await getStore(), a=settings.adAccountId;
    const previous=await read("orders.enabled");
    if(previous){
      const ids=[...new Set((await inboxList(previous)).map(l=>l.key.split("/")[0]).filter(numeric))];
      if(previous===a && ids.length===1 && !await read(cfgKey(a)))await configure(a,ids[0]);
      await chrome.storage.local.remove(["orders.enabled"]);
    }
    try{await chrome.scripting?.unregisterContentScripts({ids:["orders-messenger"]});}catch{}
    if(await read(cfgKey(a))){
      await chrome.alarms.create(alarm,{periodInMinutes:1});
      await run();
    }
  }
  async function handle(msg){
    const a=(await getStore()).settings.adAccountId;
    if(!a||msg.accountId!==a)throw Error("Tài khoản đã thay đổi.");
    const cfg=await read(cfgKey(a));
    switch(msg.type){
      case "messenger-start":{
        const page=String(msg.page||"").trim();
        const host=String(msg.host||"").trim().replace(/\/$/,"");
        const token=String(msg.token||"").trim() || (cfg?.page===page && !msg.reset ? cfg.token:"");
        const key=String(msg.key||"").trim() || (cfg?.page===page && cfg.host===host ? cfg.key:"");
        await configure(a,page,token,host,key);
        await run(true);
        break;
      }
      case "messenger-stop":
        tokenCache=null;
        await chrome.storage.local.remove([cfgKey(a),stateKey(a),prefix+"refs."+a+"."+cfg?.page]);
        break;
      case "messenger-retry":
        if(!cfg)throw Error("Cần kết nối Page trước.");
        await run(true);
        break;
      case "messenger-status":break;
      default: throw Error("Lệnh không hợp lệ.");
    }
    const current=await read(cfgKey(a));
    const ids=current?[]:[...new Set((await inboxList(a)).map(l=>l.key.split("/")[0]).filter(numeric))];
    return {enabled:!!current,page:current?.page||(ids.length===1?ids[0]:""),host:current?.host||"",
      manual:!!current?.token,busy,state:await read(stateKey(a))};
  }
  return {init,run,handle,alarm,statusOf};
})();
