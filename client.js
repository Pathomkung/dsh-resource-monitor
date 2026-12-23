window.__ModuleLoader__.load({
  id: '@local/dsh-resource-monitor',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // All arguments are constant. Guest time is already included in user/nice.
    const probe = [
      `LC_ALL=C awk '$1=="cpu" {printf "dsh-cpu %.0f %.0f\\n",$2+$3+$4+$5+$6+$7+$8+$9,$5+$6; exit}' /proc/stat`,
      `LC_ALL=C awk '/^MemTotal:/{m=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} END{print "dsh-ram",m,(a==""?f:a)}' /proc/meminfo`,
      `(LC_ALL=C df -Plk 2>/dev/null || LC_ALL=C df -Pk /) | awk 'NR>1 && $2>0 {
        size=$2; used=$3; device=$1; sub(/^.*[0-9]%[[:space:]]+/, "");
        if ($0=="/" || (index(device,"/dev/")==1 && index(device,"/dev/loop")!=1 && !seen[device]++ && n++<32 && length($0)<=128))
          print "dsh-disk",size,used,$0
      }'`,
      `(LC_ALL=C timeout -k 1 3 nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total,name --format=csv,noheader,nounits 2>/dev/null | awk '/^[0-9]+,/ {print "dsh-gpu",$0}' || :)`,
    ].join(' && ');

    async function ssh(request, method, args, signal) {
      const response = await request('/remote-ssh/api/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify(args), signal, redirect: 'error',
      });
      if (!response.ok) throw new Error('ssh');
      const result = await response.json();
      if (!result?.ok || !result.value?.ok || result.value.truncated) throw new Error('ssh');
      return result.value;
    }

    async function profiles(request = fetch, signal) {
      const data = await ssh(request, 'listProfiles', {}, signal);
      return data.profiles.filter(p => typeof p?.id === 'string' && p.id.length > 0)
        .map(({ id, name }) => ({ id, name: typeof name === 'string' && name.trim() ? name : id }));
    }

    async function sample(id, request = fetch, signal) {
      if (!id) {
        const response = await request('/api/resource-monitor.snapshot', { signal, cache: 'no-store', redirect: 'error' });
        if (!response.ok) throw new Error('local');
        return response.json();
      }
      const { stdout } = await ssh(request, 'remoteExec', { profileId: id, command: probe }, signal);
      if (typeof stdout !== 'string' || stdout.length > 8192) throw new Error('linux');
      const cpu = /^dsh-cpu (\d+) (\d+)\r?$/m.exec(stdout);
      const ram = /^dsh-ram (\d+) (\d+)\r?$/m.exec(stdout);
      if (!cpu || !ram) throw new Error('linux');
      const disks = Array.from(stdout.matchAll(/^dsh-disk (\d+) (\d+)(?: (\/[^\r\n]*))?\r?$/gm),
        m => ({ drive: m[3] ?? '/', capacity: m[1] * 1024, used: m[2] * 1024 }));
      const root = disks.find(d => d.drive === '/');
      return {
        total: Number(cpu[1]), idle: Number(cpu[2]), memory: ram[1] * 1024, available: ram[2] * 1024,
        drive: '/', disks, capacity: root?.capacity ?? null, used: root?.used ?? null,
        gpuRows: Array.from(stdout.matchAll(/^dsh-gpu (.+)$/gm), m => m[1]),
      };
    }

    // nvidia-smi reports MiB. Unsupported fields must not look like idle hardware.
    function gpuReadings(rows) {
      const cards = [];
      if (!Array.isArray(rows)) return cards;
      const counter = s => /^\d+$/.test(s) && Number.isSafeInteger(+s) ? +s : null;
      for (const row of rows) {
        if (typeof row !== 'string' || row.length > 256) continue;
        const [id, util, taken, size, ...model] = row.split(',').map(s => s.trim());
        const index = counter(id), load = counter(util), used = counter(taken), total = counter(size);
        const memory = used != null && total > 0 && used <= total;
        if (index == null || !memory && (load == null || load > 100)) continue;
        cards.push({ index, name: model.join(', '), load: load != null && load <= 100 ? load : null,
          used: memory ? used : null, total: memory ? total : null, vram: memory ? used / total * 100 : null });
      }
      return cards;
    }

    function diskIndex(disks, selected) {
      return Math.max(0, disks.findIndex(d => d.drive === selected));
    }

    function measure(raw, prev) {
      const { total, idle, memory, available, capacity, used } = raw;
      const valid = (n, max) => Number.isFinite(n) && n >= 0 && Number.isFinite(max) && max > 0 && n <= max;
      if (!valid(idle, total) || !valid(available, memory)) throw new Error('invalid');
      const byDrive = new Map();
      for (const d of Array.isArray(raw.disks) ? raw.disks : [raw]) {
        if (typeof d?.drive !== 'string' || !d.drive || !valid(d.used, d.capacity)) continue;
        byDrive.set(d.drive, { drive: d.drive, used: d.used, capacity: d.capacity, percent: d.used / d.capacity * 100 });
      }
      const disks = [...byDrive.values()].sort((a, b) =>
        Number(b.drive === raw.drive) - Number(a.drive === raw.drive) || a.drive.localeCompare(b.drive, 'en', { numeric: true }));
      if (!disks.length) disks.push({ drive: raw.drive || '/', percent: null });
      const elapsed = total - prev?.total, rest = idle - prev?.idle;
      return {
        cpu: valid(rest, elapsed) ? (elapsed - rest) / elapsed * 100 : null,
        ram: (memory - available) / memory * 100,
        disk: valid(used, capacity) ? used / capacity * 100 : null, disks,
        gpus: gpuReadings(raw.gpuRows),
        raw, time: Date.now(), start: !prev,
      };
    }

    function append(history, point) {
      const recent = history.filter(p => p.time >= point.time - 60000 && p.time < point.time);
      const previous = recent.at(-1)?.gpus;
      if (point.gpus?.length === 0 && previous?.length) {
        // Keep labels during a driver timeout, never repeat the previous readings.
        point = { ...point, gpus: previous.map(({ index, name }) => ({ index, name, load: null, vram: null })) };
      }
      return [...recent, point];
    }

    function line(history, key) {
      const end = history.at(-1)?.time;
      return history.map((p, i) => {
        if (p[key] == null) return '';
        const x = Math.round(240 - (end - p.time) / 250);
        return (p.start || history[i - 1]?.[key] == null ? 'M' : 'L') + x + ',' + Math.round(100 - p[key]);
      }).filter(Boolean).join(' ');
    }

    function gpuLine(history, index) {
      return line(history.map(({ time, start, gpus }) => ({
        time, start, load: gpus.find(card => card.index === index)?.load,
      })), 'load');
    }

    const labels = {
      en: {
        title: 'Resource monitor', machine: 'Select computer', local: 'This computer', disk: 'Disk',
        pause: 'Pause monitoring', resume: 'Resume monitoring', paused: 'Paused', now: 'Now', ago: '60s ago',
        show: 'Show resource monitor', hide: 'Collapse resource monitor', loading: 'Reading usage…',
        loadingProfiles: 'Loading SSH profiles…', noProfiles: 'Add a profile in Remote SSH', noSSH: 'Remote SSH unavailable', retry: 'Retry',
        failed: 'Cannot read system usage', offline: 'Check the Linux SSH connection', chart: 'CPU and RAM usage over 60 seconds, 0–100%',
        gpuChart: 'GPU usage over 60 seconds, 0–100%',
      },
      th: {
        title: 'ทรัพยากรระบบ', machine: 'เลือกเครื่อง', local: 'เครื่องนี้', disk: 'ดิสก์',
        pause: 'พักการวัด', resume: 'วัดต่อ', paused: 'พักอยู่', now: 'ตอนนี้', ago: '60 วินาทีก่อน',
        show: 'แสดงกราฟทรัพยากร', hide: 'พับกราฟทรัพยากร', loading: 'กำลังอ่านค่า…',
        loadingProfiles: 'กำลังโหลดโปรไฟล์ SSH…', noProfiles: 'เพิ่มโปรไฟล์ใน Remote SSH', noSSH: 'Remote SSH ไม่พร้อมใช้งาน', retry: 'ลองใหม่',
        failed: 'อ่านค่าระบบไม่ได้', offline: 'ตรวจสอบการเชื่อมต่อ SSH กับ Linux', chart: 'การใช้ CPU และ RAM ใน 60 วินาที ระดับ 0–100%',
        gpuChart: 'การใช้ GPU ย้อนหลัง 60 วินาที ระดับ 0–100%',
      },
      zh: {
        title: '资源监视器', machine: '选择设备', local: '本机', disk: '磁盘',
        pause: '暂停监控', resume: '继续监控', paused: '已暂停', now: '现在', ago: '60 秒前',
        show: '展开资源监视器', hide: '收起资源监视器', loading: '正在读取…',
        loadingProfiles: '正在加载 SSH 连接…', noProfiles: '在 Remote SSH 中添加连接', noSSH: 'Remote SSH 不可用', retry: '重试',
        failed: '无法读取资源使用情况', offline: '请检查 Linux SSH 连接', chart: '过去 60 秒的 CPU 和内存使用率，0–100%',
        gpuChart: '过去 60 秒的 GPU 使用率，0–100%',
      },
    };

    const css = `
      /* The optional Cordis inventory takes a whole row whenever it is visible. */
      div:has(> [data-slot="sidebar.footer.action"] > [data-slot-item] > .dsrm) { flex-wrap:wrap; }
      .dsrm { --cpu:var(--dsw-alias-brand-primary); --ram:var(--dsw-alias-state-success-primary);
        --dim:var(--dsw-alias-label-secondary); --rule:var(--dsw-alias-border-l1);
        font:inherit; font-size:12px; line-height:1.4; font-variant-numeric:tabular-nums;
        color:var(--dsw-alias-label-primary); flex:1 0 calc(100% - 8px); box-sizing:border-box; min-width:0; margin:4px 4px 2px;
        padding:6px 8px 8px; border-top:1px solid var(--rule); container-type:inline-size; }
      .dsrm .bar, .dsrm .readout { display:flex; align-items:center; gap:6px; }
      .dsrm .bar { gap:2px; margin:0 -4px 5px; }
      .dsrm .picker { position:relative; display:flex; align-items:center; min-width:0; flex:1; }
      .dsrm button { appearance:none; border:0; background:transparent; display:grid; place-items:center; min-width:27px; color:var(--dim);
        font:inherit; cursor:pointer; height:27px; border-radius:6px; padding:0 5px; }
      .dsrm .picker button { display:flex; align-items:center; gap:6px; width:100%; min-width:0;
        font-size:13px; color:var(--dsw-alias-label-primary); text-align:left; }
      .dsrm .picker button span { flex:1; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
      .dsrm .picker svg { flex:none; }
      .dsrm .picker button > svg:first-child { color:var(--dsw-alias-menu-icon, var(--dim)); }
      .dsrm .picker > button { font-weight:550; }
      .dsrm .picker > button[aria-expanded=true] { background:var(--dsw-alias-interactive-bg-hover, var(--rule)); }
      .dsrm .picker > button[aria-expanded=true] svg:last-child { transform:rotate(180deg); }
      .dsrm:has(.machine-menu) { position:relative; z-index:100; }
      .dsrm .machine-menu { position:absolute; left:0; bottom:calc(100% + 4px); z-index:1;
        box-sizing:border-box; width:min(236px, 100cqw + 8px); max-height:clamp(72px, 100dvh - 290px, 320px);
        overflow-y:auto; overscroll-behavior:contain; padding:4px; border-radius:14px;
        background:var(--dsw-alias-bg-layer-2); box-shadow:0 0 0 1px var(--rule), 0 6px 24px var(--dsw-alias-border-l2); }
      .dsrm .machine-menu button { min-height:30px; height:auto; padding:4px 8px; border-radius:10px; line-height:20px; }
      .dsrm .machine-menu button:focus-visible { outline-offset:-2px; background:var(--dsw-alias-interactive-bg-hover, var(--rule)); }
      .dsrm .machine-menu button:focus-visible span { white-space:normal; overflow-wrap:anywhere; }
      .dsrm .machine-heading { padding:3px 8px; color:var(--dsw-alias-label-tertiary, var(--dim)); font-size:11px; line-height:15px; }
      .dsrm .machine-divider { height:1px; margin:3px 8px; background:var(--dsw-alias-border-l2); }
      .dsrm .machine-note { padding:5px 8px; color:var(--dim); line-height:20px; }
      @media (hover:hover) {
        .dsrm button:hover { background:var(--dsw-alias-interactive-bg-hover, var(--rule)); color:var(--dsw-alias-label-primary); }
      }
      .dsrm button:focus-visible { outline:2px solid var(--cpu); outline-offset:1px; }
      .dsrm .metrics { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
      .dsrm .readout { color:var(--dim); font-size:11px; font-weight:550; }
      .dsrm .readout strong { margin-left:auto; font-size:17px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .dsrm .readout::before { content:''; width:12px; border-top:2px solid var(--cpu); }
      .dsrm .readout:last-child::before { border-top:2px dashed var(--ram); }
      .dsrm .plot { position:relative; margin:8px 3px 0; height:clamp(38px,6.5vh,68px); }
      .dsrm .plot svg { display:block; width:100%; height:100%; overflow:visible; }
      .dsrm .notice { display:flex; justify-content:center; align-items:center; gap:4px; color:var(--dim);
        min-height:68px; font-size:12px; text-align:center; }
      .dsrm .notice button { color:var(--cpu); flex:none; text-decoration:underline; }
      .dsrm .axis, .dsrm .storage { display:flex; justify-content:space-between; align-items:baseline; gap:4px; }
      .dsrm .axis { color:var(--dim); font-size:11px; margin:4px 0 8px; }
      .dsrm .storage { margin-top:7px; }
      .dsrm .storage span { font-size:11px; color:var(--dim); margin-left:auto; }
      .dsrm .track { margin-top:5px; background:var(--rule); height:4px; border-radius:2px; }
      .dsrm .track div { background:var(--dim); height:100%; border-radius:inherit; }
      .dsrm .cards { max-height:132px; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; }
      .dsrm .gpu { margin-bottom:7px; }
      .dsrm .gpu-name { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; flex:1; }
      .dsrm .gpu .storage { margin-top:3px; align-items:center; gap:7px; }
      .dsrm .gpu svg { flex:1; min-width:28px; height:18px; overflow:visible; margin:0 2px; color:var(--ram); }
      .dsrm .gpu .storage span { margin-left:0; }
      .dsrm .gpu .vram span { margin-left:auto; display:block; }
      .dsrm .gpu .track div:not(.near-full) { background:var(--ram); }
      .dsrm .track .near-full { background:var(--dsw-alias-state-warn-primary); }
      .dsrm .disk-window { overflow:clip; }
      .dsrm .disk-rail { display:flex; margin-inline:-6px; }
      .dsrm .disk-page { flex:0 0 100%; min-width:0; padding-inline:6px; box-sizing:border-box; white-space:nowrap; }
      .dsrm .disk-name { overflow:hidden; text-overflow:ellipsis; }
      .dsrm .disk-page .storage span { flex:none; }
      .dsrm .disk-dots { display:flex; justify-content:center; flex-wrap:wrap; max-height:48px; overflow-y:auto;
        scrollbar-width:thin; margin-bottom:-6px; }
      .dsrm .disk-dots input { appearance:none; cursor:pointer; display:grid; place-items:center; flex:0 0 24px;
        width:24px; height:24px; padding:0; margin:0; border:0; border-radius:50%; background:transparent; }
      .dsrm .disk-dots input::before { content:''; width:6px; height:6px; border-radius:50%;
        background:var(--dim); opacity:.8; }
      .dsrm .disk-dots input:checked::before { width:9px; height:9px; background:var(--dsw-alias-label-primary); opacity:1; }
      .dsrm .disk-dots input:focus-visible { outline:2px solid var(--cpu); outline-offset:-3px; }
      @media (hover:hover) { .dsrm .disk-dots input:hover { background:var(--rule); } }
      @media (prefers-reduced-motion: no-preference) {
        .dsrm .disk-rail { transition:transform 240ms cubic-bezier(.2,0,0,1); }
      }
      @media (forced-colors:active) { .dsrm .disk-dots input { appearance:auto; } .dsrm .disk-dots input::before { content:none; } }
      .dsrm .folded { display:flex; justify-content:flex-start; gap:7px; width:100%; }
      @container (max-width:205px) { .dsrm .storage span { display:none } .dsrm .metrics { gap:8px }
        .dsrm .disk-page .storage { display:grid; grid-template-columns:minmax(0,1fr) auto; row-gap:0; }
        .dsrm .disk-page .storage b { grid-area:1 / 2; }
        .dsrm .disk-page .storage span { display:block; grid-column:1 / -1; margin-left:0; white-space:normal; }
        .dsrm .readout { gap:3px } .dsrm .readout strong { font-size:14px } }
      @container (max-width:175px) { .dsrm .vram b { display:none } .dsrm .gpu .storage { gap:4px; } }
      @media (max-height:600px) { .dsrm .axis {margin-bottom:2px} .dsrm .storage {margin-top:2px} }
    `;

    function icon(path, size = 15) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }));
    }
    const pct = value => value == null ? '—' : Math.round(value) + '%';
    const space = (used, total) => {
      const unit = total >= 2 ** 40 ? 2 ** 40 : 2 ** 30;
      const format = n => (n / unit).toFixed(unit === 2 ** 40 ? 2 : 1);
      return `${format(used)} / ${format(total)} ${unit === 2 ** 40 ? 'TiB' : 'GiB'}`;
    };

    function Gpu({ card, history, t }) {
      const { index, name, load, used, total, vram } = card;
      const model = name.replace(/^NVIDIA (?:GeForce )?/, '').replace(/(?: Laptop)? GPU$/, '');
      const label = history.at(-1).gpus.length > 1 ? `GPU ${index}` : 'GPU';
      return h('div', { className: 'gpu', role: 'group', 'aria-label': name || label },
        h('div', { className: 'storage', title: name }, label,
          h('span', { className: 'gpu-name' }, model),
          h('svg', { viewBox: '0 0 240 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': t('gpuChart') },
            h('path', { d: gpuLine(history, index), stroke: 'currentColor', fill: 'none', strokeWidth: 1.6,
              strokeLinecap: 'round', strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke' })),
          h('b', null, pct(load))),
        h('div', { className: 'storage vram', title: vram == null ? undefined : `${used} / ${total} MiB` }, 'VRAM',
          h('span', null, vram == null ? '—' : space(used * 2 ** 20, total * 2 ** 20)), vram != null && h('b', null, pct(vram))),
        vram != null && h('div', { className: 'track' }, h('div', { className: vram >= 90 ? 'near-full' : '', style: { width: `${vram}%` } })));
    }

    function DiskPager({ disks, t }) {
      const group = React.useId();
      const [selected, select] = React.useState(null);
      const index = diskIndex(disks, selected);
      const label = d => `${t('disk')} ${d.drive}`;
      return h(React.Fragment, null,
        h('div', { className: 'disk-window', dir: 'ltr' },
          h('div', { className: 'disk-rail', style: { transform: `translateX(${-100 * index}%)` } },
            disks.map((d, i) => {
              const amount = d.percent == null ? '' : space(d.used, d.capacity);
              return h('div', { className: 'disk-page', key: d.drive, 'aria-hidden': i !== index, title: `${label(d)}  ${amount}` },
                h('div', { className: 'storage' }, h('div', { className: 'disk-name' }, label(d)),
                  h('span', null, amount), h('b', null, pct(d.percent))),
                h('div', { className: 'track' }, h('div', { className: d.percent >= 90 ? 'near-full' : '', style: { width: `${d.percent ?? 0}%` } })));
            }))),
        disks.length > 1 && h('div', { className: 'disk-dots', dir: 'ltr', role: 'radiogroup', 'aria-label': t('disk') },
          disks.map((d, i) => h('input', { key: d.drive, type: 'radio', name: group, checked: i === index,
            'aria-label': label(d), title: label(d), onChange: () => select(d.drive) }))));
    }

    function Chart({ history, paused, t }) {
      const p = history.at(-1);
      const { memory, available } = p.raw;
      return h(React.Fragment, null,
        h('div', { className: 'metrics' },
          h('div', { className: 'readout' }, 'CPU', h('strong', null, pct(p.cpu))),
          h('div', { className: 'readout', title: space(memory - available, memory) }, 'RAM', h('strong', null, pct(p.ram)))),
        h('div', { className: 'plot' },
          h('svg', { viewBox: '0 0 240 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': t('chart') },
            h('path', { d: 'M0 0H240 M0 50H240 M0 100H240 M60 0V100 M120 0V100 M180 0V100',
              stroke: 'var(--rule)', strokeWidth: 1, fill: 'none', vectorEffect: 'non-scaling-stroke' }),
            ['ram', 'cpu'].map(key => h('path', { key, d: line(history, key), stroke: `var(--${key})`,
              fill: 'none', strokeWidth: 1.8, strokeDasharray: key === 'ram' ? '5 3' : undefined,
              strokeLinejoin: 'round', strokeLinecap: 'round', vectorEffect: 'non-scaling-stroke' }))),
          ['ram', 'cpu'].map(key => p[key] != null && h('span', { key, style: { position: 'absolute', right: -2.5,
            top: `calc(${100 - p[key]}% - 2.5px)`, width: 5, height: 5, borderRadius: '50%', background: `var(--${key})` } }))),
        h('div', { className: 'axis' }, h('span', null, t('ago')), h('span', null, t(paused ? 'paused' : 'now'))),
        p.gpus.length > 0 && h('div', { className: 'cards' }, p.gpus.map(card => h(Gpu, { key: card.index, card, history, t }))),
        h(DiskPager, { disks: p.disks, t }));
    }

    function Readings({ id, paused, t }) {
      const [history, setHistory] = React.useState([]);
      const [error, setError] = React.useState(false);
      const [attempt, retry] = React.useReducer(n => n + 1, 0);
      const [visible, setVisible] = React.useState(!document.hidden);
      React.useEffect(() => {
        const update = () => setVisible(!document.hidden);
        document.addEventListener('visibilitychange', update);
        return () => document.removeEventListener('visibilitychange', update);
      }, []);
      React.useEffect(() => {
        if (paused || !visible) return;
        const controller = new AbortController();
        let timer, previous;
        setError(false);
        setHistory(list => list.filter(p => p.time >= Date.now() - 60000));
        async function poll() {
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(id ? 15000 : 5000)]);
            const raw = await sample(id, fetch, signal);
            signal.throwIfAborted();
            const point = measure(raw, previous);
            previous = raw;
            setHistory(list => append(list, point));
            timer = setTimeout(poll, id ? 5000 : 2000);
          } catch {
            if (!controller.signal.aborted) setError(true);
          }
        }
        poll();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [paused, visible, attempt, id]);
      if (error && !paused) return h('div', { className: 'notice', role: 'status' }, t(id ? 'offline' : 'failed'),
        h('button', { type: 'button', onClick: retry }, t('retry')));
      if (!history.length) return h('div', { className: 'notice', role: 'status' }, t(paused ? 'paused' : 'loading'));
      return h(Chart, { history, paused, t });
    }

    const machineIcon = id => icon(id ? 'M3 4h18v6H3z M3 14h18v6H3z M6 7h1 M6 17h1' : 'M3 4h18v13H3z M12 17v3 M8 20h8', 14);

    function MachinePicker({ id, machines, reload, choose, t }) {
      const [shown, show] = React.useState(false);
      const trigger = React.useRef(null);
      const menu = React.useRef(null);
      const label = id ? 'SSH · ' + (machines?.find(m => m.id === id)?.name ?? id) : t('local');
      const status = machines === undefined ? 'loadingProfiles' : machines === null ? 'noSSH' : 'noProfiles';

      React.useLayoutEffect(() => {
        if (!shown) return;
        const panel = menu.current;
        const doc = panel.ownerDocument;
        if (!panel.contains(doc.activeElement)) {
          const current = panel.querySelector('[aria-checked=true]') || panel.querySelector('button');
          current.focus({ preventScroll: true });
          if (panel.scrollHeight > panel.clientHeight) current.scrollIntoView({ block: 'nearest', container: 'nearest' });
        }
        const outside = e => { if (!panel.parentElement?.contains(e.target)) show(false); };
        doc.addEventListener('pointerdown', outside, true);
        doc.addEventListener('focusin', outside);
        return () => {
          doc.removeEventListener('pointerdown', outside, true);
          doc.removeEventListener('focusin', outside);
        };
      }, [shown, machines]);

      function close() {
        show(false);
        trigger.current.focus({ preventScroll: true });
      }
      function navigate(e) {
        if (e.key === 'Tab') return close();
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') return close();
        const items = [...menu.current.querySelectorAll('button')];
        const next = items.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1);
        const index = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (next + items.length) % items.length;
        items[index].focus();
      }
      function row(value, name) {
        return h('button', { key: value, type: 'button', role: 'menuitemradio', tabIndex: -1,
          'aria-checked': id === value, title: name, onClick: () => { close(); if (id !== value) choose(value); } },
          machineIcon(value), h('span', null, name), id === value && icon('M5 12l5 5L20 7', 14));
      }
      function openMenu() { reload(); show(true); }
      return h('div', { className: 'picker' },
        h('button', { type: 'button', ref: trigger, title: label, 'aria-label': t('machine') + ': ' + label,
          'aria-haspopup': 'menu', 'aria-expanded': shown, onClick: shown ? close : openMenu,
          onKeyDown: e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openMenu(); } } },
          machineIcon(id), h('span', null, label), icon('M6 9l6 6 6-6', 13)),
        shown && h('div', { className: 'machine-menu', ref: menu, role: 'menu', 'aria-label': t('machine'), onKeyDown: navigate },
          h('div', { className: 'machine-heading' }, t('machine')), row('', t('local')),
          h('div', { className: 'machine-divider', role: 'separator' }),
          h('div', { className: 'machine-heading' }, 'Remote SSH'),
          machines?.map(m => row(m.id, m.name)),
          !machines?.length && h('div', { className: 'machine-note', role: 'status' }, t(status))));
    }

    function Monitor({ wide, t }) {
      const [id, select] = React.useState('');
      const [machines, setMachines] = React.useState();
      const [paused, pause] = React.useState(false);
      const [open, toggle] = React.useState(() => window.innerHeight > 500);
      const [refresh, reload] = React.useReducer(n => n + 1, 0);
      React.useEffect(() => {
        if (!wide || !open) return;
        const controller = new AbortController();
        profiles(fetch, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
          .then(list => { if (!controller.signal.aborted) setMachines(list); })
          .catch(() => { if (!controller.signal.aborted) setMachines(null); });
        return () => controller.abort();
      }, [wide, open, refresh]);
      if (!wide) return null;
      const action = paused ? 'resume' : 'pause';
      return h('section', { className: 'dsrm', 'aria-label': t('title') }, h('style', null, css),
        !open ? h('button', { className: 'folded', type: 'button', title: t('show'), 'aria-expanded': false,
          onClick: () => toggle(true) }, icon('M2 12h5l4-9 4 18 3-9h4'), t('title')) :
        h(React.Fragment, null,
          h('div', { className: 'bar' },
            h(MachinePicker, { id, machines, reload, t, choose: value => { select(value); pause(false); } }),
            h('button', { type: 'button', onClick: () => pause(!paused), title: t(action), 'aria-label': t(action) },
              icon(paused ? 'M7 4l12 8-12 8Z' : 'M8 5v14 M16 5v14')),
            h('button', { type: 'button', onClick: () => toggle(false), title: t('hide'), 'aria-label': t('hide'),
              'aria-expanded': true }, icon('M6 9l6 6 6-6'))),
          h(Readings, { key: id, id, paused, t })));
    }

    return {
      profiles, sample, measure, append, line, gpuLine, diskIndex,
      inject: ['slots', 'locale'],
      apply(ctx) {
        const ns = 'resource-monitor';
        ctx.effect(() => ctx.locale.register(ns, labels), 'resource-monitor: labels');
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: ns, order: -10, locale: ns,
        }, Monitor));
      },
    };
  },
});
