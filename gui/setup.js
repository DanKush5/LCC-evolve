(function () {
  'use strict';
  const roleHelp = {single:'Run the model and coding tools on this PC.', orchestrator:'Manage workers from this PC. Model weights and the server stay on the workers.', worker:'Share this PC with a fleet. You control when it accepts work.'};
  function mount(main,{el,api,data,models,finish}) {
    const user = data.user || {};
    let role = user.fleet?.enabled ? 'orchestrator' : user.worker ? 'worker' : 'single';
    let model = models?.current, hw, step=0, checking=false, failure='', busy=false, install=false, tune=false;
    let sleep=user.power?.sleepWhenIdle ?? false, hours=data.effective['power.serviceHours'], host=user.worker?.host || '0.0.0.0';
    let peer='', adminWake='Keep', boot=false;
    let wake=user.worker?.allowWake === true, power=user.worker?.allowPowerOff === true, quiet=user.fleet?.wake?.quietHours || '';
    const card = el('section',{class:'wizard'}); main.append(card);
    const check = (label,on,set) => el('label',{},el('input',{type:'checkbox',checked:on,onchange:e=>set(e.target.checked)}),' '+label);
    const text = (label,value,set) => el('label',{},label+' ',el('input',{value,oninput:e=>set(e.target.value)}));
    const button = (label,func,primary=false) => el('button',{class:primary?'save-btn':'button',disabled:busy,onclick:func},label);
    async function detect() {
      checking=true; draw();
      try { hw=await api('GET','/api/setup/check'); if (!user.server?.model && (hw.hw.gpu?.vramMB || 0) < 8192) model='qwen3.5-4b'; }
      catch(e){failure=e.message;}
      checking=false; draw();
    }
    function pages() {
      return ['Role','Hardware',...(role==='orchestrator'?[]:['Model']), 'Network & power',...(role==='orchestrator'?[]:['Calibration']),'Local files & tools','Review'];
    }
    async function next() {
      failure=''; step++; draw();
      if(pages()[step]==='Hardware' && !hw) await detect();
    }
    async function apply() {
      busy=true;failure='';draw();
      try {
        const set={'power.sleepWhenIdle':sleep,'power.serviceHours':hours};
        if(role!=='orchestrator' && model)set['server.model']=model;
        const fleet={...user.fleet,enabled:role==='orchestrator',...(role==='orchestrator'?{useLocal:false,wake:{...user.fleet?.wake,quietHours:quiet}}:{})};
        const worker=role==='worker'?{...user.worker,host,allowWake:wake,allowPowerOff:power}:null;
        await api('PUT','/api/user',{setupDone:true,set,fleet,worker});
        if(install) {
          let r=await api('POST','/api/setup/install',{role,model});
          const progress=el('pre',{role:'status'});card.replaceChildren(el('h2',{},'Installing components'),progress);
          while(r.state==='running') {progress.textContent=r.output || 'Starting setup…';await new Promise(done=>setTimeout(done,1200));r=await api('GET','/api/setup/install');}
          if(r.state!=='done')throw Error(r.output || 'Component installation failed');
        }
        await finish(tune && role!=='orchestrator'?'Calibration':role==='single'?'Activity':'Fleet');
      } catch(e) {failure=e.errors?.map(e=>e.key+' · '+e.msg).join(' ') || e.message;busy=false;draw();}
    }
    function draw() {
      const names=pages(), title=names[step], content=el('fieldset',{}); content.disabled=busy;
      if(title==='Role') for(const [value,label] of [['single','Single PC'],['orchestrator','Fleet orchestrator'],['worker','Fleet worker']]) {
        content.append(el('label',{class:'role-choice'},el('input',{type:'radio',name:'install-role',value,checked:value===role,onchange:()=>{role=value;}}),
          el('strong',{},label),el('small',{},roleHelp[value])));
      }
      if(title==='Hardware') {
        const h=hw?.hw;
        if(h)content.append(el('p',{},[h.cpu?.name,h.cpu?.cores+' CPU cores',Math.round(h.ramMB/1024)+' GiB RAM',hw.diskGB+' GB disk available',h.gpu?h.gpu.name+' · '+h.gpu.vramMB+' MB VRAM':'GPU driver telemetry unavailable'].join(' · ')),
          hw.diskGB<10 && el('p',{},'Less than 10 GB free. Check the model download size before installing.') || '',
          el('p',{},hw.windows ? [hw.windows.powerPlan, 'Hyper-V service · '+(hw.windows.hyperV || 'unavailable')].join(' · ') : 'Windows power and Hyper-V checks unavailable.'));
        content.append(button(checking?'Checking hardware…':'Check again',detect));
      }
      if(title==='Model') {
        const select=el('select',{onchange:e=>{model=e.target.value;draw();}},(models?.models || []).map(m=>el('option',{value:m.id},m.label+(m.present?' · downloaded':' · not downloaded')))); select.value=model;
        const m=models?.models.find(x=>x.id===model);
        content.append(el('label',{},'Local model ',select),el('p',{},[m?.sizeGB && m.sizeGB+' GB download',m?.minVramGB && m.minVramGB+' GB recommended VRAM'].filter(Boolean).join(' · ')));
      }
      if(title==='Network & power') {
        content.append(text('Service hours',hours,v=>hours=v),check('Allow idle sleep on this PC',sleep,v=>sleep=v));
        if(role==='worker') {
          const opts=[...new Set([host,...hw?.ips || [],'127.0.0.1','0.0.0.0'])];
          const s=el('select',{onchange:e=>host=e.target.value},opts.map(v=>el('option',{value:v},v==='0.0.0.0'?'All interfaces (0.0.0.0)':v)));s.value=host;
          content.append(el('label',{},'Worker listen address ',s),check('Permit Wake on LAN after enrollment',wake,v=>wake=v),
            check('Allow the orchestrator to shut down this PC',power,v=>power=v),el('small',{},'Hardware wake requires the Ethernet adapter and firmware to permit wake packets.'));
        }
        if(role!=='single' && hw?.canInstall) {
          const quote = s => "'" + s.replace(/'/g,"''") + "'";
          const command = el('code',{});
          const repaint=()=>{const valid=/^(?:\d{1,3}\.){3}\d{1,3}$/.test(peer) && peer.split('.').every(p=>+p<256);
            command.textContent=valid || adminWake!=='Keep' || boot ? '& ' + quote(data.home+'/setup/lc-admin-setup.ps1') +
              ' -Role '+role+' -Port '+(role==='worker'?(user.worker?.port || 8090):(user.fleet?.enrollPort || 8091))+
              (valid?' -Firewall -Peer '+peer:'')+' -HardwareWake '+adminWake+(boot?' -StartAtBoot -WorkerAccount '+quote(hw.workerAccount):'') : 'Enter a peer IPv4 address to prepare its firewall rule.';};
          const policy=el('select',{onchange:e=>{adminWake=e.target.value;repaint();}},['Keep','Enable','Disable'].map(x=>el('option',{value:x},x)));policy.value=adminWake;
          content.append(el('details',{},el('summary',{},'Administrator setup'),
            el('p',{},'Open administrator PowerShell and run the command to allow the peer through the private firewall or change adapter wake.'),
            text('Peer LAN IPv4',peer,v=>{peer=v;repaint();}),role==='worker' && check('Start worker before sign-in',boot,v=>{boot=v;repaint();}),role==='worker' && el('label',{},'Hardware wake ',policy),command,
            el('details',{},el('summary',{},'Review the script'),el('pre',{},hw.adminScript)),
            button('Check again',detect),el('pre',{},hw.windows ? JSON.stringify(hw.windows,null,2) : 'Windows settings unavailable.')));repaint();
        }
        if(role==='orchestrator')content.append(text('Quiet hours for automatic wake (e.g. 23:00-07:00)',quiet,v=>quiet=v));
      }
      if(title==='Calibration')content.append(el('p',{},'A full sweep can use nearly all available GPU, RAM and CPU for 20–40 minutes. Quick estimation takes seconds.'),
        check('Open calibration after setup',tune,v=>tune=v));
      if(title==='Local files & tools')content.append(el('p',{},'Settings are stored in user.json in '+data.home+'. Samples are in state/activity-history and diagnostics are in logs/.'),
        el('p',{},'The idle watcher can unload the model after '+data.effective['power.serverIdleMin']+' minutes. Use lc stop to end local work. Select the previous model to roll back.'),
        el('p',{},'Setup adds lc to your user PATH. Downloads use the pinned runtime release. Fleet workers receive model requests and configured jobs on your LAN.'),
        hw?.canInstall ? check('Install or verify components for this role',install,v=>install=v) : el('small',{},'Component installation is available on Windows.'));
      if(title==='Review') content.append(el('p',{},roleHelp[role]),el('ul',{},
        [role!=='orchestrator' && 'Model · '+model, 'Service hours · '+(hours || 'all day'), 'Idle sleep · '+(sleep?'allowed':'off'),
          role==='worker' && 'Worker address · '+host,role==='worker' && 'Remote power off · '+(power?'allowed':'off'),
          install?'Install and verify role components':'Save settings only',tune && role!=='orchestrator' && 'Open calibration'].filter(Boolean).map(t=>el('li',{},t))));
      card.replaceChildren(el('small',{},'Setup · '+(step+1)+' of '+names.length),el('h2',{},title),content,
        el('p',{role:'alert',class:'error-inline'},failure),el('footer',{},step>0 && button('Back',()=>{step--;draw();}),
          button('Skip setup',async()=>{try{await api('PUT','/api/user',{setupDone:true});finish('Activity');}catch(e){failure='Could not save: '+e.message;draw();}}),step<names.length-1?button('Continue',next,true):button('Apply',apply,true)));
    }
    draw();
  }
  window.LCSetup={mount};
})();
