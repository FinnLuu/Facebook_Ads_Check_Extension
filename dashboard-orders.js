window.AdsOrders = (() => {
  const $ = id => document.getElementById("orders-" + id);
  const esc = value => escapeHtml(String(value ?? ""));
  const money = n => esc(formatMoney(n, context.currency));
  const showDate = date => date.split("-").reverse().join("/");
  const period = range => showDate(range.since) + (range.since === range.until ? "" : " – " + showDate(range.until));
  const signed = n => '<b class="' + (n < 0 ? "order-loss" : "order-positive") + '">' + (n<0?"Lỗ ":n>0?"Lời ":"Hòa vốn ") + money(Math.abs(n)) + "</b>";
  const option = (id, name, selected) => '<option value="' + esc(id) + '"' + (selected ? " selected" : "") + ">" + esc(name) + "</option>";
  const sum = (list, key) => list.reduce((v,x) => v + x[key], 0);
  let context, data, editor, serial = 0;
  const error = e => { $("error").textContent = e.message || "Không tải được đơn hàng."; };
  const call = (type, fields = {}) => sendMessage({ type, accountId:context.accountId,range:context.range,...fields });

  async function render(settings, all, scope, range) {
    const current = ++serial;
    if (editor && (editor.accountId !== settings.adAccountId || editor.currency !== settings.currency)) close(true);
    context = {accountId:settings.adAccountId, currency:settings.currency, range, all:all.filter(c=>c.id), scope:scope.filter(c=>c.id)};
    $("period").textContent = period(range) + " · " + settings.currency;
    data = null;
    $("body").innerHTML = "";
    $("leads").hidden = $("badge").hidden = true;
    if (!context.accountId) { $("error").textContent = "Hãy kết nối tài khoản Meta trong Thiết lập."; return; }
    try {
      const [view,info]=await Promise.all([call("order-view"),call("messenger-status")]);
      if(current!==serial)return;
      data=view;
      showApi(info);
      $("error").textContent = "";
      draw();
    } catch(e) { if (current === serial) error(e); }
  }

  function draw() {
    const { all, scope } = context;
    const { leads, rows } = data;
    $("badge").hidden = $("leads").hidden = !leads.length;
    $("badge").textContent = leads.length;
    $("leads").innerHTML = '<h3>Messenger · ' + leads.length + ' khách chờ xác nhận</h3><p class="small">Danh sách chờ không lọc theo ngày. Kiểm tra chiến dịch trước khi nhập tiền.</p>' +
      leads.slice(0,limit).map((lead,i) => {
        const target = all.find(c=>c.id===lead.campaignId) || (lead.campaignId?{id:lead.campaignId,name:"Campaign ngoài kỳ"}:null);
        return '<div class="order-lead"><div><strong>' + esc(lead.name) + '</strong> <span class="pill good">' + esc(lead.status) +
          '</span><div class="small">' + (lead.possibleDuplicate?"Có thể trùng khách đã có · ":"") + esc(lead.match || "Chưa rõ nguồn") + (lead.adId ? " · " + esc(lead.adId) : "") + (lead.adName && lead.adName!==lead.adId ? " · " + esc(lead.adName) : "") + '</div></div>' +
          '<select aria-label="Campaign của ' + esc(lead.name) + '">' + option("", "Chọn campaign", !target) +
          (target && !all.includes(target)?[target,...all]:all).map(c=>option(c.id,c.name+" · "+c.id,c.id===target?.id)).join("") +
          '</select><button data-lead="' + i + '" class="order-edit">Nhập tiền</button><button data-dismiss="' + i + '">Bỏ qua</button></div>';
      }).join("");
    if(leads.length>limit)$("leads").insertAdjacentHTML("beforeend",'<button type="button" data-more="1">Xem thêm khách</button>');
    const campaigns = [...scope];
    if (viewState.campaign === "all" && viewState.tag === "all") {
      for (const row of rows) if (!campaigns.some(c=>c.id === row.campaignId)) {
        campaigns.push({id:row.campaignId, name:"Campaign " + row.campaignId, spend:null, purchases:null});
      }
    }
    const selected=rows.filter(r=>campaigns.some(c=>c.id===r.campaignId));
    const spend=sum(campaigns,"spend"),gross=sum(selected,"revenue")-sum(selected,"cogs");
    const ready=selected.length && selected.every(r=>r.cogs!=null) && campaigns.every(c=>c.spend!=null);
    $("profit").innerHTML='<div>Đơn đã nhập<b>'+sum(selected,"orders")+'</b></div><div>Lãi trước Ads<b>'+
      (selected.length && selected.every(r=>r.cogs!=null)?money(gross):"—")+'</b></div><div>Chi quảng cáo<b>'+
      (campaigns.every(c=>c.spend!=null)?money(spend):"—")+'</b></div><div>Tạm tính sau Ads'+
      (ready?signed(gross-spend):"<b>Chưa đủ dữ liệu</b>")+'</div><small>Toàn bộ campaign đang hiển thị · chỉ tính đơn đã lưu</small>';
    $("body").innerHTML = campaigns.map(c=>{
      const entries = rows.filter(r=>r.campaignId===c.id);
      const names = entries.flatMap(r=>(r.details||[]).map(d=>d.name));
      const count = sum(entries,"orders"), revenue = sum(entries,"revenue");
      const complete = entries.length && entries.every(r=>r.cogs!=null) && c.spend!=null;
      const label = count+" / "+(c.purchases??"—");
      const action = document.querySelector('#campaign-table [data-orders="'+c.id+'"]');
      if (action) action.textContent = count ? count + " đơn" : "Nhập đơn";
      return '<tr><td><strong>'+esc(c.name)+'</strong><small>'+esc(c.id)+'</small></td><td>'+ (esc(names.slice(0,3).join(", ")) || (entries.length?"Tổng CRM":"—")) +
        (names.length>3?" +"+(names.length-3):"")+'</td><td class="num"><span class="pill '+ (count===c.purchases?"good":"warn") +'">'+label+
        '</span></td><td class="num">'+money(entries.length?revenue:null)+'</td><td class="num">'+money(c.spend)+'</td><td class="num">'+
        (complete?signed(revenue-sum(entries,"cogs")-c.spend):"—")+'</td><td class="num">'+(entries.length&&c.spend>0?(revenue/c.spend).toFixed(2)+"×":"—")+
        '</td><td><button type="button" class="order-edit" data-orders="'+esc(c.id)+'">'+(entries.length?"Xem đơn":"+ Nhập đơn")+'</button></td></tr>';
    }).join("") || '<tr><td colspan="8">Chưa có campaign. Chọn kỳ có quảng cáo hoặc bấm Làm mới.</td></tr>';
  }

  function addLine(item = {}) {
    const {range,ads} = editor;
    const node = document.createElement("div");
    node.className = "order-line";
    node.lead = {leadKey:item.leadKey||"",status:item.status||""};
    node.previousAd = item.adId ? {id:item.adId,name:item.adName||item.adId} : null;
    node.innerHTML = '<label>Tên khách'+ (item.status?" · "+esc(item.status):"") +'<input data-field="name" autocomplete="off" maxlength="100" placeholder="Nhập tên khách" value="'+esc(item.name)+'"></label>'+
      '<label>Ngày mua<input type="date" data-field="date" min="'+range.since+'" max="'+range.until+'" value="'+(item.date||range.until)+'"></label>'+
      '<label>Doanh thu<input data-field="revenue" inputmode="numeric" placeholder="0" value="'+(item.revenue??"")+'"></label>'+
      '<label>Lãi trước Ads<input data-field="gross" inputmode="text" placeholder="Có thể âm" value="'+(item.gross??"")+'"></label>'+
      '<button type="button" class="order-remove" aria-label="Bỏ dòng đơn hàng" title="Bỏ dòng">×</button>'+
      '<label class="order-ad">Quảng cáo<select data-field="ad"></select></label>';
    $("lines").append(node);
    adOptions(node,ads);
    for (const field of node.querySelectorAll("input[inputmode]")) formatInput(field);
    return node;
  }
  function adOptions(node,ads) {
    const select = node.querySelector("select");
    const value = select.options.length ? select.value : node.previousAd?.id;
    const choices = [...ads];
    if (node.previousAd && !ads.some(a=>a.id===node.previousAd.id)) choices.push(node.previousAd);
    select.innerHTML = option("","Chưa rõ quảng cáo · chỉ tính cho campaign",!value) +
      choices.map(a=>option(a.id,a.name+" · "+a.id+(a.purchases!=null?" · "+a.purchases+" lượt mua":""),a.id===value)).join("");
    select.adChoices = choices;
  }

  async function open(id, lead) {
    if (!data) return toast("Chờ tải danh sách đơn hàng.");
    const campaign = context.all.find(c=>c.id===id) || {id,name:"Campaign "+id,spend:null,purchases:null};
    const saved = data.rows.filter(r=>r.campaignId===id);
    const state = editor = { ...context, campaign, saved, ads:[], dirty:!!lead, saving:false,
      candidates: data.leads.filter(l=>l.campaignId===id) };
    $("title").textContent = campaign.name;
    $("context").textContent = "ID "+id+" · "+period(state.range)+" · "+(campaign.purchases??"—")+" lượt mua Meta · "+state.currency;
    $("lines").replaceChildren();
    $("message").textContent = "";
    $("ads-note").textContent = "Đang tải quảng cáo trong kỳ…";
    $("save").disabled = false;
    const legacy = saved.filter(r=>!r.details);
    const missing = Math.max(0,Math.floor(campaign.purchases || 0)-sum(saved,"orders")-Number(!!lead));
    $("note").textContent = "Mỗi dòng là một đơn. Nhập lãi sau giá vốn và các chi phí khác, trước khi trừ tiền Ads. Dòng trống không được tính." +
      (missing ? " Còn "+missing+" lượt mua Meta chưa đối chiếu." : "") +
      (legacy.length ? " Đã có tổng CRM ngày "+legacy.map(r=>showDate(r.date)).join(", ")+". Không nhập trùng các ngày này." : "");
    for (const row of saved) for (const d of row.details||[]) addLine({...d,date:row.date});
    if (lead) addLine({name:lead.name,status:lead.status,leadKey:lead.key,adId:lead.campaignId===id?lead.adId:"",adName:lead.adName});
    for (let i=0; i<Math.min(20,missing); i++) addLine();
    if (!$("lines").children.length && !legacy.length) addLine();
    suggest();
    totals();
    $("dialog").showModal();
    $("dialog").scrollTop = 0;
    try {
      const ads = await call("order-ads",{campaignId:id});
      if (editor!==state) return;
      state.ads = ads;
      for (const line of $("lines").children) adOptions(line,ads);
      $("ads-note").textContent = ads.length ? "Hiệu quả từng quảng cáo · chỉ tính đơn đã gắn đúng quảng cáo." : "Không có quảng cáo chi tiêu trong kỳ này.";
      totals();
    } catch {
      if (editor===state) $("ads-note").textContent = "Không tải được danh sách quảng cáo. Bạn vẫn có thể lưu đơn theo campaign.";
    }
  }
  function suggest() {
    const selected = new Set([...$("lines").children].map(line=>line.lead.leadKey));
    const candidates = editor.candidates.filter(l=>!selected.has(l.key));
    $("suggestions").replaceChildren();
    if (!candidates.length) return;
    $("suggestions").textContent = "Khách từ Messenger";
    for (const lead of candidates) {
      const button=document.createElement("button");
      button.type="button";
      button.className="order-edit";
      button.textContent="+ "+lead.name+" · "+lead.status;
      button.title=lead.match || "";
      button.onclick=()=>{
        const blank=[...$("lines").children].find(node=>!node.lead.leadKey &&
          [...node.querySelectorAll("input:not([type=date]),select")].every(input=>!input.value));
        const node=addLine({...lead,leadKey:lead.key});
        if(blank) blank.replaceWith(node);
        editor.dirty=true;
        suggest();
        node.querySelector('[data-field="revenue"]').focus();
      };
      $("suggestions").append(button);
    }
  }
  function amount(s) {
    const value = String(s).trim();
    if (!/^-?(?:\d+|\d{1,3}(?:[. ]\d{3})+)$/.test(value)) return null;
    const n = Number(value.replace(/[. ]/g,""));
    return Number.isSafeInteger(n) && Math.abs(n)<=1e12 ? n : null;
  }
  function formatInput(field) {
    const n = amount(field.value);
    if (n!==null) field.value=n.toLocaleString("vi-VN");
  }
  function readLines(strict) {
    const list = [];
    for (const line of $("lines").children) {
      const input = key=>line.querySelector('[data-field="'+key+'"]');
      const name = input("name").value.trim(), date = input("date").value, select=input("ad");
      if (!name && !input("revenue").value && !input("gross").value && !select.value && !line.lead.leadKey) continue;
      const revenue = amount(input("revenue").value), gross = amount(input("gross").value);
      let problem;
      if (!name) problem=["name","Nhập tên khách."];
      else if (!date || date < editor.range.since || date > editor.range.until) problem=["date","Chọn ngày mua trong kỳ."];
      else if (revenue==null || revenue<0) problem=["revenue","Nhập doanh thu nguyên không âm."];
      else if (gross==null || gross>revenue) problem=["gross","Nhập lãi trước Ads, tối đa bằng doanh thu."];
      if (problem) {
        if (strict) { input(problem[0]).focus(); throw Error(problem[1]); }
        continue;
      }
      const ad = select.adChoices.find(a=>a.id===select.value);
      list.push({date,name,revenue,gross,adId:ad?.id||"",adName:ad?.name||"",...line.lead});
    }
    return list;
  }
  function totals() {
    const list = readLines(false), {campaign,ads,saved} = editor;
    const old = saved.filter(r=>!r.details);
    const revenue=sum(list,"revenue")+sum(old,"revenue"), count=list.length+sum(old,"orders");
    const net = sum(list,"gross")+sum(old,"revenue")-sum(old,"cogs")-campaign.spend;
    const kpi=(title,value)=>'<div><small>'+title+'</small><strong>'+value+'</strong></div>';
    $("kpis").innerHTML = kpi("Đơn đã nhập",count)+kpi("Doanh thu",money(revenue))+kpi("Chi quảng cáo",money(campaign.spend))+
      kpi("Lãi sau Ads",count&&campaign.spend!=null&&old.every(r=>r.cogs!=null)?signed(net):"—")+
      kpi("ROAS",count&&campaign.spend>0?(revenue/campaign.spend).toFixed(2)+"×":"—");
    $("breakdown").innerHTML = !ads.length ? "" : '<div class="table-scroll"><table><thead><tr><th>Quảng cáo</th><th>Khách</th><th class="num">Đơn nhập / Meta</th><th class="num">Doanh thu</th><th class="num">Chi Ads</th><th class="num">Lãi sau Ads</th><th class="num">ROAS</th></tr></thead><tbody>'+
      ads.map(ad=>{
        const part=list.filter(d=>d.adId===ad.id);
        const rev=sum(part,"revenue");
        return '<tr><td>'+esc(ad.name)+'<small>'+esc(ad.id)+'</small></td><td>'+esc(part.map(d=>d.name).join(", ")||"—")+
          '</td><td class="num">'+part.length+' / '+ad.purchases+'</td><td class="num">'+money(part.length?rev:null)+'</td><td class="num">'+money(ad.spend)+'</td><td class="num">'+
          (part.length?signed(sum(part,"gross")-ad.spend):"—")+'</td><td class="num">'+(part.length&&ad.spend>0?(rev/ad.spend).toFixed(2)+"×":"—")+'</td></tr>';
      }).join("")+'</tbody></table></div>';
  }
  function close(force=false) {
    if (!force && (editor?.saving || (editor?.dirty && !confirm("Đóng và bỏ các thay đổi chưa lưu?")))) return;
    $("dialog").close();
    editor = null;
    $("suggestions").replaceChildren();
    $("lines").replaceChildren();
    $("breakdown").replaceChildren();
  }
  async function save() {
    const state = editor;
    if (!state || state.saving) return;
    try {
      const list=readLines(true);
      const groups = new Map(state.saved.filter(r=>r.details).map(r=>[r.date,{date:r.date,expected:r.revision,details:[]}]));
      for (const {date,...item} of list) {
        if (state.saved.some(r=>r.date===date&&!r.details)) throw Error("Đã có tổng CRM ngày "+showDate(date)+". Không nhập trùng.");
        if (!groups.has(date)) groups.set(date,{date,expected:null,details:[]});
        groups.get(date).details.push(item);
      }
      const changes = [...groups.values()].filter(g=>JSON.stringify(state.saved.find(s=>s.date===g.date)?.details)!==JSON.stringify(g.details));
      if (!changes.length) throw Error("Chưa có thay đổi để lưu.");
      if (list.length<sum(state.saved.filter(r=>r.details),"orders") && !confirm("Lưu danh sách mới và xóa các đơn đã bỏ?")) return;
      state.saving=true;
      $("save").disabled=true;
      await sendMessage({type:"order-save",accountId:state.accountId,range:state.range,campaignId:state.campaign.id,changes});
      if (state!==editor) return;
      close(true);
      toast("Đã cập nhật đơn hàng.");
      await refresh();
    } catch(e) {
      if (state===editor) { $("message").textContent=e.message; $("save").disabled=false; state.saving=false; }
      else error(e);
    }
  }

  let apiAccount, limit=30;
  function showApi(info,fill=false) {
    const {enabled,page,host,state:s,manual}=info;
    $("inbox").textContent=enabled?"Cấu hình Page API":"Kết nối Page API";
    $("stop").hidden=$("retry").hidden=!enabled;
    if(fill || apiAccount!==context.accountId || $("setup").hidden){
      if(apiAccount!==context.accountId) $("setup").hidden=true;
      apiAccount=context.accountId;
      $("page").value=page;
      $("token").value=$("key").value="";
      $("token").placeholder=manual?"Đã lưu token riêng":"Thử quyền Meta hiện có";
      $("host").value=host;
      $("reset").checked=false;
    }
    let line=enabled?"Page "+page+" · Quét nền qua API":"Kết nối Page API để tự quét khách Đã đặt hàng hoặc Đã thanh toán.";
    if(s){
      line+=" · "+(s.done?"Đã duyệt hết các trang API":"Đã duyệt")+" "+s.checked+" hội thoại · "+s.orders+" có nhãn mua · "+s.matched+" khớp nguồn.";
      if(s.skipped)line+=" Bỏ qua "+s.skipped+" hội thoại thiếu thông tin hoặc không đọc được.";
      if(s.probe)line+=" Trang vừa kiểm tra nhận "+s.probe.received+" hội thoại, "+(s.probe.named??"—")+" tên khách, "+s.probe.read+" truy vấn nhãn thành công, "+s.probe.denied+" lỗi.";
      if(s.catalog)line+=s.catalog.error?" Danh mục nhãn Page lỗi "+s.catalog.error+".":" Danh mục Page có "+s.catalog.total+" nhãn, "+s.catalog.purchase+" nhãn mua.";
      if(s.at)line+=" Lần kiểm tra "+new Date(s.at).toLocaleString("vi-VN")+".";
      if(s.error)line+=" "+s.error;
      else if(s.unnamed || (s.checked && !s.orders))line+=" Chưa xác nhận được đầy đủ nhãn mua qua API. Không thể kết luận là không có đơn.";
      if(s.webhookError)line+=" Không đọc được webhook nguồn quảng cáo.";
      else if(!host)line+=" Chưa kết nối webhook để nhận nguồn quảng cáo mới.";
    }
    $("help").classList.toggle("order-error",!!(s?.error||s?.webhookError));
    $("help").textContent=line;
  }
  async function syncAction(action){
    const fields={};
    if(action==="start"){
      fields.page=$("page").value.trim();
      fields.token=$("token").value.trim();
      fields.reset=$("reset").checked;
      fields.host=$("host").value.trim().replace(/\/$/,"");
      fields.key=$("key").value.trim();
      if(fields.host){
        if(!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(fields.host))throw Error("Địa chỉ Worker không hợp lệ.");
        if(!await chrome.permissions.request({origins:[fields.host+"/*"]}))throw Error("Chưa cấp quyền đọc Worker của bạn.");
      }
    }
    const a=context.accountId;
    const buttons=["start","retry","stop"].map($);
    buttons.forEach(b=>b.disabled=true);
    $("error").textContent="";
    try{
      const info=await call("messenger-"+action,fields);
      if(context.accountId!==a)return;
      showApi(info,true);
      if(!info.state?.error)$("setup").hidden=true;
    }finally{buttons.forEach(b=>b.disabled=false);}
  }
  function bind() {
    $("inbox").onclick=()=>{$("setup").hidden=!$("setup").hidden;};
    for(const action of ["start","stop","retry"])$(action).onclick=()=>syncAction(action).catch(error);
    const fromButton=e=>{
      const id=e.target.closest("[data-orders]")?.dataset.orders;
      if (id) open(id);
    };
    $("body").onclick=fromButton;
    document.getElementById("campaign-table").addEventListener("click",fromButton);
    $("leads").onclick=async e=>{
      const btn=e.target.closest("button");
      if (!btn || !data) return;
      try {
        if(btn.dataset.more){limit+=30;draw();return;}
        if (btn.dataset.dismiss!=null) {
          await call("order-dismiss",{key:data.leads[btn.dataset.dismiss].key});
          await refresh();
        } else {
          const select=btn.parentElement.querySelector("select");
          if (!select.value) {select.focus();return toast("Hãy chọn campaign của khách.");}
          open(select.value,data.leads[btn.dataset.lead]);
        }
      } catch(e) {error(e);}
    };
    $("close").onclick=()=>close();
    $("dialog").oncancel=e=>{e.preventDefault();close();};
    $("add").onclick=()=>{addLine().querySelector("input").focus();};
    $("lines").oninput=()=>{editor.dirty=true;$("message").textContent="";totals();};
    $("lines").addEventListener("focusout",event=>{if(event.target.hasAttribute("inputmode"))formatInput(event.target);});
    $("lines").onclick=e=>{
      const btn=e.target.closest(".order-remove");
      if (btn) {btn.parentElement.remove();editor.dirty=true;suggest();totals();}
    };
    $("save").onclick=save;
    chrome.storage.onChanged.addListener((changes,area)=>{
      if(area!=="local" || !context?.accountId)return;
      const a=context.accountId;
      if(changes["orders.api.state."+a])call("messenger-status").then(info=>{if(context.accountId===a)showApi(info);}).catch(error);
      if(changes["orders.inbox."+a])refresh().catch(error);
    });
  }
  return {bind,render,amount};
})();
