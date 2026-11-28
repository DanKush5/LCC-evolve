(function () {
  function panel(el,api,role,refresh) {
    const box=el('section',{class:'card enrollment'}), output=el('p',{role:'status'}), list=el('div',{});
    const button=(label,fn)=>el('button',{class:'button',onclick:async e=>{
      const btn=e.currentTarget;btn.disabled=true;
      try{await fn();}catch(e){output.textContent=e.message;}finally{btn.disabled=false;}
    }},label);
    const command=el('code',{},'powershell -ExecutionPolicy Bypass -File .\\lc-join.ps1 .\\worker.lcjoin');
    let lastRequests;
    async function pending() {
      const requests=await api('GET','/api/fleet/enrollments');
      const signature=JSON.stringify(requests);
      if(lastRequests===signature)return;
      lastRequests=signature;
      list.replaceChildren(...requests.map(r=>{
        const code=el('input',{placeholder:'6-digit worker code',maxLength:6,'aria-label':'Code on the worker'});
        const name=el('input',{value:r.name,'aria-label':'Approved worker name'});
        const cap=el('input',{type:'number',min:1,max:256,placeholder:'Use reported slots','aria-label':'Allowed slots'});
        const decide=async action=>{await api('POST','/api/fleet/decide',{id:r.id,action,code:code.value,name:name.value,capacity:cap.value?+cap.value:null});output.textContent='Decision saved';await refresh();await pending();};
        return el('article',{class:'worker-card'},el('h4',{},r.computer+' · '+r.user),el('p',{},[r.os,r.hardware].join(' · ')),
          el('p',{},'Connection from '+r.ip+' · reported '+r.ips.join(', ')+' · MAC '+r.macs.join(', ')),
          !r.ips.includes(r.ip) && el('strong',{},'Connection address differs from the reported interfaces.'),
          el('p',{},'Requested worker profile · invitation '+r.name+' · created '+new Date(r.created).toLocaleString()),
          el('p',{},'Disk free · '+(r.diskGB ?? '?')+' GB · Hyper-V '+r.hyperV+' · Wake '+r.wakeAdapters),
          r.warnings?.length>0 && el('p',{class:'error-inline'},r.warnings.join(' · ')),
          el('p',{},'Verification code · '+r.code),el('div',{class:'fleet-grid'},name,cap,code),button('Approve',()=>decide('approve')),button('Reject',()=>decide('reject')),button('Reject and block MAC',()=>decide('block')));
      }));
      if(!requests.length)list.textContent='No pending enrollments.';
    }
    if(role==='orchestrator') {
      const fresh=el('input',{type:'checkbox'});
      const name=el('input',{placeholder:'gpu-pc','aria-label':'New worker name'});
      box.append(el('h3',{},'Add worker'),name,el('label',{},fresh,' Include verified downloads for a new Windows PC'),button('Create signed invitation',async()=>{
        const invite=await api('POST','/api/fleet/invite',{name:name.value,fresh:fresh.checked});
        command.textContent='powershell -ExecutionPolicy Bypass -File .\\lc-join.ps1 .\\'+invite.package.name+'.lcjoin';
        const url=URL.createObjectURL(new Blob([JSON.stringify(invite)],{type:'application/json'}));
        const link=el('a',{href:url,download:invite.package.name+'.lcjoin'},'Download invitation');link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
        output.textContent='Send the invitation and lc-join.ps1 to the worker. Verify fingerprint '+invite.package.fleetId+' on its screen. Expires '+new Date(invite.package.expires).toLocaleString()+'.';
      }),el('p',{},'On the worker, open the invitation in Fleet or run this command from the kit folder.'),
      command,button('Copy command',async()=>{await navigator.clipboard.writeText(command.textContent);output.textContent='Command copied';}),
      el('a',{href:'/api/fleet/bootstrap'+location.search,download:'lc-join.ps1'},'Download bootstrap'),
      el('h4',{},'Pending enrollments'),button('Refresh requests',pending),list);
      box.refresh=pending;
    } else {
      let invite;
      const file=el('input',{type:'file',accept:'.lcjoin,application/json','aria-label':'Signed worker invitation',onchange:async e=>{
        invite=null;
        try{const f=e.target.files[0];if(!f || f.size>65536)throw Error('Choose a small .lcjoin file');invite=JSON.parse(await f.text());
          output.textContent='Compare this fingerprint with the orchestrator: '+invite.package.fleetId;}
        catch(err){output.textContent=err.message;}
      }});
      const status=async()=>{const r=await api('POST','/api/join/status');output.textContent=r.code?'Awaiting approval · verify '+r.code+' on the orchestrator':r.error || 'Enrollment '+r.state; if(r.state==='approved') await refresh();};
      box.refresh=async()=>{const c=await api('GET','/api/config');if(c.joining)await status();};
      box.append(el('h3',{},'Join a fleet'),file,button('Request enrollment',async()=>{
        if(!invite)throw Error('Choose a signed invitation first');
        if(!confirm('Does this fingerprint match the orchestrator?\n'+invite.package.fleetId))return;
        const conf=await api('GET','/api/config');
        const r=await api('POST','/api/join',{invite,fingerprint:invite.package.fleetId,wake:conf.user.worker?.allowWake === true});
        output.textContent='Awaiting approval · verify '+r.code+' on the orchestrator.';
      }),button('Check approval and start worker',status));
    }
    box.append(output);return box;
  }
  window.LCEnroll={panel};
})();
