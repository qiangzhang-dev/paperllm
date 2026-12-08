// Only non-secret composer preferences belong in browser storage. Credentials
// are managed by the local service; changing either picker never saves a connection.
const common = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const labels = { auto:'自动', none:'不启用', minimal:'极低', low:'低', medium:'中', high:'高', xhigh:'极高', max:'最高' };
export function effortLabel(value) { return labels[value] || value; }
export function effortChoices(item) {
  const declared = Array.isArray(item?.supportedEfforts);
  return ['auto', ...(declared
    ? [...new Set(item.supportedEfforts.filter(x => x !== 'auto' && Object.hasOwn(labels, x)))]
    : common)];
}
export function preferenceKey(connection) {
  return connection?.baseUrl ? 'paperdesk.composer.v1:' + JSON.stringify([connection.baseUrl, connection.apiStyle]) : '';
}
export function chatOptions({api, onChange}) {
  const $ = id => document.getElementById(id);
  const picker = $('chatModel'), effortPicker = $('chatEffort'), manualBox = $('manualModelBox'), manualInput = $('manualModel');
  const status = $('modelStatus'), refresh = $('refreshModels'), connect = $('chatConnect');
  let conn = null, scope = '', catalog = [], model = '', effort = 'auto', manual = false, customDraft = '';
  let phase = 'idle', problem = '', version = 0, visible = false, fallback = false;
  function remember() {
    if (scope) try { localStorage.setItem(scope, JSON.stringify({model, effort, manual:manual && !fallback})); } catch {}
  }
  function restore() {
    let p; try { p = JSON.parse(localStorage.getItem(scope)); } catch {}
    model = (typeof p?.model === 'string' ? p.model : conn?.model || '').slice(0,200);
    effort = Object.hasOwn(labels, p?.effort) ? p.effort : 'auto';
    manual = p?.manual === true; fallback = false;
    customDraft = manual ? model : '';
  }
  function option(select, value, text) {
    const o = document.createElement('option'); o.value = value; o.textContent = text; select.append(o);
  }
  function render() {
    const ready = !!conn?.configured, busy = phase === 'loading';
    picker.replaceChildren(); picker.disabled = !ready;
    if (!ready) option(picker, '', conn ? '尚未配置连接' : '正在读取连接…');
    else {
      for (const m of catalog) option(picker, 'id:' + m.id, m.id);
      // A previous choice remains usable while loading or when listing fails.
      if (!manual && model && !catalog.some(m => m.id === model)) option(picker, 'id:' + model, model);
      if (!model && !manual && !catalog.length) option(picker, '', busy?'正在获取模型…':'请选择模型…');
      option(picker, 'manual', '手动填写模型 ID…');
      picker.value = manual ? 'manual' : model ? 'id:' + model : '';
    }
    picker.title = ready && !manual ? model : '';
    manualBox.hidden = !ready || !manual;
    if (manualInput.value !== customDraft) manualInput.value = customDraft;
    const descriptor = catalog.find(m => m.id === model);
    const choices = effortChoices(descriptor);
    // Do not discard a saved capability before its catalog has arrived.
    if (!choices.includes(effort) && !(!descriptor && phase !== 'done' && effort === 'max')) effort = 'auto';
    if (!choices.includes(effort)) choices.push(effort);
    effortPicker.replaceChildren();
    for (const value of choices) option(effortPicker, value, effortLabel(value));
    effortPicker.value = effort; effortPicker.disabled = !ready || !model;
    effortPicker.title = Array.isArray(descriptor?.supportedEfforts)
      ? '手动档位来自网关为此模型返回的信息。自动使用模型默认值。'
      : '网关未声明此模型的强度档位；自动使用模型默认值，手动档位以服务端支持为准。';
    refresh.hidden = !ready; refresh.disabled = busy;
    connect.hidden = !conn || (ready && phase !== 'failed');
    connect.textContent = ready ? '检查连接' : '配置连接';
    status.textContent = !conn ? '正在读取连接…' : !ready ? (conn.credentialError ? '原 Key 无法解密，请替换或清除。' : '先配置 API 连接，之后不用重复填写。')
      : busy ? '正在获取模型列表…'
      : phase === 'failed' ? (problem + ' 可手动填写模型 ID。')
      : !catalog.length && phase === 'done' ? '网关未列出模型，可手动填写 ID。'
      : manual ? '手动 ID 未经列表验证，以网关为准。'
      : catalog.length ? '网关列出 ' + catalog.length + ' 个模型' : '可打开模型选择器获取列表。';
    onChange?.();
  }
  async function fetchModels(force = false) {
    if (!conn?.configured || phase === 'loading' || (!force && phase !== 'idle')) return;
    const rev = ++version;
    phase = 'loading'; problem = ''; render();
    try {
      const data = await api('/api/models' + (force ? '?refresh=1' : ''));
      if (rev !== version) return;
      catalog = (Array.isArray(data?.models) ? data.models : []).filter(m => typeof m?.id === 'string' && m.id);
      phase = 'done';
      if ((!manual || fallback) && catalog.length) {
        manual = false; fallback = false;
        if (!catalog.some(m => m.id === model)) { model = catalog[0].id; effort = 'auto'; }
      } else if (!manual && !catalog.length) {
        manual = true; fallback = true; customDraft = model;
      }
    } catch (e) {
      if (rev !== version) return;
      phase = 'failed'; problem = e.message || '未能获取模型列表。';
      if (!catalog.length && !manual) { manual = true; fallback = true; customDraft = model; }
    }
    render(); remember();
  }
  picker.addEventListener('change', () => {
    manual = picker.value === 'manual'; fallback = false;
    model = manual ? customDraft.trim() : picker.value.slice(3);
    render(); remember();
    if (manual) manualInput.focus();
  });
  manualInput.addEventListener('input', () => {
    fallback = false; customDraft = manualInput.value; model = customDraft.trim();
    render(); remember();
  });
  effortPicker.addEventListener('change', () => { effort = effortPicker.value; remember(); onChange?.(); });
  refresh.addEventListener('click', () => { void fetchModels(true); });
  picker.addEventListener('focus', () => { void fetchModels(); });
  connect.addEventListener('click', () => $('settingsBtn').click());
  return {
    configure(next, reset = false) {
      const nextScope = preferenceKey(next);
      if (!reset && conn && scope === nextScope && conn.connectionRevision === next.connectionRevision && conn.configured === next.configured && conn.hasKey === next.hasKey && conn.credentialError === next.credentialError) return;
      version++; conn = next; scope = nextScope; phase = 'idle'; catalog = []; problem = ''; restore();
      if (visible && conn.configured) void fetchModels();
      else render();
    },
    // Preparing a crop may reveal the composer, but must not contact the
    // gateway, even for discovery. Opening the picker/tab explicitly still can.
    show(open, discover = true) { visible = open && discover; if (visible) void fetchModels(); },
    selection() { return {model, effort}; },
    canSend() { return !!conn?.configured && !!model; }
  };
}
