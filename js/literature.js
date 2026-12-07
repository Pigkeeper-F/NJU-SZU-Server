/* Small, resumable literature workflow. All network operations use the local server. */
(function (root) {
  'use strict';
  const key = 'research_literature_runs_v1';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(key)) || {}; } catch (_) {}
  const states = {};
  const stageNames = { plan: '解析方案', search: '检索文献', screen: '筛选文献', acquire: '获取材料', extract: '提取数据', review: '人工核查' };
  const statusNames = { running: '执行中', waiting: '需要与你讨论', completed: '产物已生成 · 待核查', cancelled: '已停止', failed: '执行失败' };
  const panel = document.createElement('section'); panel.className = 'literature-panel'; panel.setAttribute('aria-label', '文献数据获取执行');
  document.getElementById('module-space').before(panel);
  const node = (tag, text, cls) => { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (cls) el.className = cls; return el; };
  function persist() { try { localStorage.setItem(key, JSON.stringify(saved)); } catch (_) {} }
  function state(id) { return states[id] || (states[id] = { run: null, loading: false, watching: false, error: '', answer: '', choices: {}, skip: {}, initialized: false }); }
  function active() { const s = Store.getState(); return s.modules.find(m => m.id === s.activeModuleId); }
  function supported(mod) { return mod && ['download-data', 'literature-mining'].includes(mod.type); }
  async function request(url, body) {
    const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' }, body: JSON.stringify(body) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || '文献流程服务不可用'); return data;
  }
  function modelOptions(mod) {
    let settings = null;
    try {
      const api = root.Store?.llmSettings;
      settings = api ? api.resolve(api.read()) : JSON.parse(localStorage.getItem('fa_llm_settings_v1')) || null;
    } catch (_) {}
    return { ...root.CodexUI.getConnection(mod), credential: root.ApiKeys?.getActiveCredential() || null, settings };
  }
  function notify(id) {
    if (Store.getState().modules.find(mod => mod.id === id)?.type === 'download-data') return;
    const t = state(id), run = t.run;
    if (!run || run.status === 'running') return;
    const notice = run.status + '|' + run.updatedAt;
    if (saved[id]?.notice === notice) return;
    saved[id].notice = notice; persist();
    if (run.status === 'waiting') Store.appendMessage(id, '文献获取暂停在“' + stageNames[run.stage] + '”，需要与你讨论：\n' + run.questions.join('\n') + '\n可先继续对话讨论；确定后在上方答复并继续，也可上传并关联缺少的材料。', 'assistant');
    if (run.status === 'completed') {
      Store.appendMessage(id, '本批文献获取已生成成果：' + run.candidateCount + ' 篇候选、' + run.selected.length + ' 篇入选、' + run.rowCount + ' 行提取记录。请查看数据表、原文出处和核查报告；未找到的值留空，所有数据仍待人工核查。', 'assistant');
      if (run.rowCount) Store.markRun(id, { dir: '.workbench/' + run.sessionId + '/output/' + run.id, artifacts: run.artifacts.map(f => ({ name: f.name, size: f.size })) });
    }
    void root.CodexUI.refresh(id);
  }
  async function watch(id) {
    const t = state(id); if (t.watching) return;
    t.watching = true;
    try {
      while (saved[id]?.id) {
        t.run = await request('/api/codex/literature/status?session=' + saved[id].sessionId + '&id=' + saved[id].id);
        t.error = ''; render();
        if (t.run.status !== 'running') { notify(id); break; }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) { t.error = '状态读取失败，已有成果保留。点击刷新状态可重连：' + error.message; }
    finally { t.watching = false; render(); }
  }
  async function start(mod) {
    if (mod?.type !== 'literature-mining') return false;
    const t = state(mod.id);
    if (mod.doc?.status !== 'approved') { t.error = '请先审核通过本模块的文献获取方案。'; render(); return; }
    if (root.ModuleSpace.isBusy() || t.loading || t.run?.status === 'running') return;
    t.loading = true; t.error = ''; render();
    try {
      const sid = await root.CodexUI.session(mod.id);
      t.run = await request('/api/codex/literature/start', { sessionId: sid, plan: mod.doc, confirm: true, ...modelOptions(mod) });
      saved[mod.id] = { id: t.run.id, sessionId: sid }; persist();
      t.answer = ''; t.choices = {}; t.skip = {};
      Store.rejectRun(mod.id, 'data', '开始新一批文献获取，产物须重新核查'); Store.setModuleStatus(mod.id, 'doing');
      void watch(mod.id);
    } catch (error) { t.error = error.message; }
    finally { t.loading = false; render(); }
  }
  async function resume(mod) {
    const t = state(mod.id);
    if (!t.run?.scholarVerification && !t.answer.trim() && !Object.values(t.choices).some(Boolean) && !Object.values(t.skip).some(Boolean)) { t.error = '请填写答复，或关联材料/明确跳过文献。'; render(); return; }
    t.loading = true; t.error = ''; render();
    try {
      const paperDecisions = t.run.selected.filter(p => t.choices[p.id] || t.skip[p.id]).map(p => ({ paperId: p.id, inputName: t.choices[p.id] || null, skip: !!t.skip[p.id] }));
      const answer = t.answer.trim();
      t.run = await request('/api/codex/literature/resume', { sessionId: saved[mod.id].sessionId, id: saved[mod.id].id, plan: mod.doc, answer, paperDecisions, confirm: true, ...modelOptions(mod) });
      if (answer) Store.appendMessage(mod.id, '文献流程补充答复：' + answer, 'user');
      t.answer = ''; t.choices = {}; t.skip = {}; void watch(mod.id);
    } catch (error) { t.error = error.message; }
    finally { t.loading = false; render(); }
  }
  async function upload(mod, input) {
    const t = state(mod.id); t.loading = true; t.error = ''; render();
    try {
      const sid = await root.CodexUI.session(mod.id);
      for (const file of input.files) {
        if (file.size > 20 * 1024 * 1024) throw new Error(file.name + ' 超过 20MB');
        const response = await fetch('/api/codex/upload?session=' + sid + '&group=material&name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'X-Workbench': '1' }, body: file });
        const result = await response.json(); if (!response.ok) throw new Error(result.error || '材料上传失败');
      }
      if (saved[mod.id]?.id) { t.run = await request('/api/codex/literature/status?session=' + sid + '&id=' + saved[mod.id].id); }
      await root.CodexUI.refresh(mod.id);
    } catch (error) { t.error = error.message; }
    finally { t.loading = false; render(); }
  }
  async function handoff(mod) {
    const t = state(mod.id), run = t.run;
    t.loading = true; t.error = ''; render();
    try {
      if (mod.doc?.status !== 'approved' || mod.doc.content !== run.plan) throw new Error('方案已变化，请重新审核并开始新运行。');
      if (run.status !== 'completed' || !run.rowCount) throw new Error('还没有可交接的数据表');
      let clean = Store.getState().modules.find(m => m.type === 'clean-data');
      if (!clean) { Store.addModule('数据清洗'); clean = Store.getState().modules.find(m => m.type === 'clean-data'); }
      if (!clean) throw new Error('请建立数据清洗模块后交接');
      if (saved[mod.id].handoffId !== run.id) {
        const target = await root.CodexUI.session(clean.id);
        const result = await request('/api/codex/import-input', { sessionId: target, sourceSessionId: run.sessionId, names: [run.id + '/extracted-data.csv'], sourceGroup: 'output', confirm: true });
        root.CodexUI.setInputBatch(clean.id, { names: result.names, label: '文献数据提取：人工确认批次 ' + run.id.slice(0, 8), text: run.plan });
        saved[mod.id].handoffId = run.id; persist();
        Store.confirmRun(mod.id);
        if (mod.type === 'download-data') Store.approveModule(mod.id);
        Store.appendMessage(clean.id, '已接收人工确认的文献提取 CSV。出处、原始材料及核查记录仍保存在上游文献获取模块；空值与 not_found 不代表零，按单独确认的清洗规则处理。批次：' + run.id, 'system');
        await root.CodexUI.refresh(clean.id);
      }
      Store.selectModule(clean.id);
    } catch (error) { t.error = error.message; }
    finally { t.loading = false; render(); }
  }
  function button(label, action, disabled, primary) { const el = node('button', label, primary ? 'primary-button' : 'quiet-button'); el.type = 'button'; el.disabled = !!disabled; el.onclick = action; return el; }
  const openSearch = document.createElement('section');
  openSearch.className = 'open-lit-card';
  const openHead = node('div', '', 'open-lit-head');
  openHead.append(node('h3', '开放文献检索（OpenAlex + PubMed）'));
  const form = document.createElement('form');
  form.className = 'open-lit-form';
  const sourceSelect = document.createElement('select');
  sourceSelect.className = 'open-lit-select';
  sourceSelect.setAttribute('aria-label', '选择开放文献来源');
  [
    ['all', '全部开放库 (OpenAlex + PubMed)'],
    ['openalex', 'OpenAlex (中英文全学科)'],
    ['pubmed', 'PubMed (生物农医)']
  ].forEach(([val, label]) => {
    const opt = document.createElement('option');
    opt.value = val; opt.textContent = label;
    sourceSelect.append(opt);
  });
  const query = document.createElement('input');
  query.className = 'open-lit-input';
  query.type = 'search';
  query.required = true;
  query.maxLength = 300;
  query.placeholder = '输入中英文关键词或 DOI（如：heat stress broiler / 奶牛 热应激）';
  query.setAttribute('aria-label', '开放文献检索词');
  const submit = node('button', '搜索文献', 'primary-button');
  submit.type = 'submit';
  const status = node('p', '直连 OpenAlex 与 PubMed，秒搜全球题录与摘要；点击标题可通过 DOI/校园网直达原文，或一键带入下方对话聊思路。', 'open-lit-status');
  status.setAttribute('role', 'status');
  const results = document.createElement('ul');
  results.className = 'open-lit-list';
  form.append(sourceSelect, query, submit);
  openSearch.append(openHead, form, status, results);

  async function openRequest(action, payload) {
    const token = root.Collab?.getState()?.token;
    const response = await fetch('/api/literature/' + action, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workbench': '1',
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || '文献服务暂不可用。');
    }
    return response;
  }

  function sendPaperToChat(row) {
    const input = document.getElementById('composer-input');
    if (!input) {
      status.textContent = '未找到下方对话框，请先切换到可对话区域。';
      return;
    }
    const lines = [
      '请帮我解读下面这篇文献的核心研究问题、方法与可借鉴的研究思路：',
      '标题：' + (row.title || ''),
      [row.authors ? '作者：' + row.authors : '', row.journal ? '期刊：' + row.journal : '', row.year ? '年份：' + row.year : ''].filter(Boolean).join(' ｜ '),
      row.doi ? 'DOI：' + row.doi : '',
      row.abstract ? '摘要：' + row.abstract : '（开放库未返回摘要，可结合标题与领域知识先梳理讨论框架）'
    ].filter(Boolean);
    input.value = lines.join('\n');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    status.textContent = '已将《' + (row.title || '该文献').slice(0, 32) + '…》填入下方对话框，点击“发送”即可与 AI 讨论思路。';
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    results.replaceChildren();
    status.textContent = '正在检索开放文献库…';
    try {
      const response = await openRequest('open-search', { query: query.value, source: sourceSelect.value });
      const { results: rows } = await response.json();
      for (const row of rows) {
        const item = document.createElement('li');
        item.className = 'open-lit-item';
        const titleRow = node('div', '', 'open-lit-title-row');
        const link = node('a', row.title || '查看原文', 'open-lit-link');
        link.href = row.url || '#';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const badge = node('span', row.source || '开放库', 'open-lit-badge');
        titleRow.append(badge, link);
        item.append(titleRow);

        const metaParts = [
          row.authors,
          row.journal,
          row.year,
          Number.isFinite(row.citedBy) ? ('被引 ' + row.citedBy) : '',
          row.doi ? ('DOI: ' + row.doi) : ''
        ].filter(Boolean);
        if (metaParts.length) item.append(node('div', metaParts.join(' · '), 'open-lit-meta'));

        if (row.abstract) {
          const abs = document.createElement('details');
          abs.className = 'open-lit-abstract';
          abs.append(node('summary', '查看摘要'), node('p', row.abstract));
          item.append(abs);
        }

        const actRow = node('div', '', 'open-lit-actions');
        actRow.append(button('带入对话聊思路', () => sendPaperToChat(row), false, true));
        if (row.pdfUrl) {
          const pdfLink = node('a', '打开开放 PDF / 原文', 'quiet-button');
          pdfLink.href = row.pdfUrl;
          pdfLink.target = '_blank';
          pdfLink.rel = 'noopener noreferrer';
          actRow.append(pdfLink);
        }
        if (row.fullTextId) {
          actRow.append(button('下载 PMC 全文 XML', async ev => {
            const control = ev.currentTarget;
            control.disabled = true;
            try {
              const res = await openRequest('open-fulltext', { id: row.fullTextId });
              const href = URL.createObjectURL(await res.blob());
              const file = document.createElement('a');
              file.href = href;
              file.download = row.fullTextId + '.xml';
              file.click();
              setTimeout(() => URL.revokeObjectURL(href), 1000);
              status.textContent = '已下载 PMC 开放全文 ' + row.fullTextId + '.xml。';
            } catch (error) {
              status.textContent = error.message;
            } finally {
              control.disabled = false;
            }
          }));
        }
        item.append(actRow);
        results.append(item);
      }
      status.textContent = rows.length ? ('检索完成，共 ' + rows.length + ' 条结果（点击标题可直达原文，或点“带入对话聊思路”）。') : '没有找到匹配文献，可以换英文关键词或更短词组再试。';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  function render() {
    const mod = active(); panel.hidden = !supported(mod) || !document.getElementById('records-view').hidden;
    if (panel.hidden) return;
    const t = state(mod.id), run = t.run;
    const downloadHistory = mod.type === 'download-data';
    panel.replaceChildren();
    if (!downloadHistory) panel.append(openSearch);
    if (!run && !saved[mod.id]?.id) { panel.hidden = downloadHistory; return; }
    const handedOff = !!run && saved[mod.id]?.handoffId === run.id;
    if (!t.initialized && saved[mod.id]?.id) { t.initialized = true; void watch(mod.id); }
    const content = node('details', undefined, 'literature-legacy-history');
    content.append(node('summary', downloadHistory ? '旧版文献批次记录（只读保留）' : '已有批次记录（可查看或继续）')); panel.append(content);
    const head = node('div', undefined, 'literature-actions');
    head.append(node('h3', '已有批次'), node('span', handedOff ? '已人工确认并交接' : run ? statusNames[run.status] : '正在读取历史记录', 'codex-status')); content.append(head);
    content.append(node('p', downloadHistory ? '这是旧版文献执行器留下的记录，不作为本次数据下载的执行依据。已有记录和成果保留；数据下载使用上方“按方案开始下载”。新的文献任务请进入文献挖掘环节。' : '这是以前按审核方案建立的批次，可查看成果或继续未完成步骤；新任务使用上方“文献任务”。', 'codex-status'));
    const actions = node('div', undefined, 'literature-actions');
    if (!run && saved[mod.id]?.id) actions.append(button('刷新旧批次状态', () => { t.error = ''; void watch(mod.id); }, t.loading || t.watching));
    if (run) actions.append(button('刷新状态', () => { t.error = ''; void watch(mod.id); }, t.loading || t.watching));
    if (run?.status === 'running' || run?.status === 'waiting') actions.append(button('停止本批执行', async () => { try { t.run = await request('/api/codex/literature/cancel', { sessionId: run.sessionId, id: run.id }); render(); } catch (error) { t.error = error.message; render(); } }, t.loading));
    content.append(actions);
    if (run) {
      const stages = node('ol', undefined, 'literature-stages');
      const keys = Object.keys(stageNames), index = keys.indexOf(run.stage);
      keys.forEach((key, i) => { const step = node('li', (handedOff || i < index ? '✓ ' : i === index ? '● ' : '') + stageNames[key]); step.setAttribute('data-current', String(!handedOff && i === index)); stages.append(step); }); content.append(stages);
      content.append(node('p', handedOff ? '本批已人工确认并交给数据清洗；原件和出处记录保留在此。' : run.progress));
      content.append(node('p', '候选 ' + run.candidateCount + ' 篇 · 入选 ' + run.selected.length + ' 篇 · 提取记录 ' + run.rowCount + ' 行（含需核查的空值）', 'codex-status'));
      if (mod.doc?.content !== run.plan || mod.doc?.status !== 'approved') content.append(node('p', '当前方案与本批审核版本不同；本批仍按冻结方案运行，变更请重新审核并开始新一批。', 'codex-error'));
      if (run.status === 'waiting' && !downloadHistory) {
        const box = node('div', undefined, 'literature-question'); box.append(node('h4', '需要与你讨论'));
        const list = node('ul'); run.questions.forEach(q => list.append(node('li', q))); box.append(list);
        const input = node('textarea'); input.rows = 4; input.maxLength = 5000; input.setAttribute('aria-label', '文献流程补充答复'); input.placeholder = '可以先在下方与 AI 讨论，确定后把决定写在这里，例如调整检索式、明确单位，或允许未找到的数据保留为空。'; input.value = t.answer; input.oninput = () => { t.answer = input.value; }; box.append(input);
        if (['acquire', 'extract'].includes(run.stage)) {
          const uploadInput = node('input'); uploadInput.type = 'file'; uploadInput.multiple = true; uploadInput.accept = '.pdf,.xml,.txt,.md,.csv,.tsv,.xlsx,.zip'; uploadInput.setAttribute('aria-label', '上传文献全文或补充材料'); uploadInput.disabled = t.loading; uploadInput.onchange = () => upload(mod, uploadInput); box.append(uploadInput);
          const materials = run.files.filter(f => f.group === 'material');
          run.selected.forEach(paper => {
            const label = node('label', paper.title, 'literature-material-row');
            const select = node('select'); select.setAttribute('aria-label', '关联材料：' + paper.title);
            const empty = node('option', '沿用已获取材料 / 暂未关联'); empty.value = ''; select.append(empty);
            materials.forEach(f => { const option = node('option', f.name.replace(/^[0-9a-f]{8}-/, '')); option.value = f.name; select.append(option); }); select.value = t.choices[paper.id] || ''; select.onchange = () => { t.choices[paper.id] = select.value; }; label.append(select);
            const skipLabel = node('label', '本轮跳过此篇（保留缺失记录）'); const skip = node('input'); skip.type = 'checkbox'; skip.checked = !!t.skip[paper.id]; skip.onchange = () => { t.skip[paper.id] = skip.checked; }; skipLabel.prepend(skip); label.append(skipLabel); box.append(label);
          });
        }
        box.append(button(run.scholarVerification ? '验证后继续执行' : '提交答复并继续执行', () => resume(mod), t.loading || mod.doc?.status !== 'approved', true)); content.append(box);
      }
      if (run.status === 'completed' && !downloadHistory) content.append(button(saved[mod.id]?.handoffId === run.id ? '查看已交接的清洗模块' : '核查通过，将提取表交给清洗', () => handoff(mod), t.loading || !run.rowCount, true));
      if (run.artifacts.length) {
        const files = node('details'); files.open = ['waiting', 'completed'].includes(run.status); files.append(node('summary', '本批材料与成果 · ' + run.artifacts.length));
        const list = node('div', undefined, 'literature-files');
        run.artifacts.filter(f => !/run-state\.(json|tmp)$/.test(f.name)).forEach(f => { const link = node('a', f.name.slice(run.id.length + 1) + ' · ' + Math.ceil(f.size / 1024) + 'KB'); link.href = '/api/codex/download?session=' + run.sessionId + '&group=output&name=' + encodeURIComponent(f.name); list.append(link); }); files.append(list); content.append(files);
      }
    }
    if (t.error) content.append(node('p', t.error, 'codex-error'));
  }
  function snapshotContext(id) {
    return JSON.parse(JSON.stringify({ binding: saved[id] || null, state: states[id] || null }));
  }
  function restoreContext(id, snapshot) {
    const current = states[id];
    if (current?.loading || current?.watching || current?.run?.status === 'running') return false;
    const value = snapshot ? JSON.parse(JSON.stringify(snapshot)) : {};
    const next = { ...saved };
    if (value.binding) next[id] = value.binding; else delete next[id];
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch (_) { return false; }
    saved = next;
    states[id] = value.state || { run: null, loading: false, watching: false, error: '', answer: '', choices: {}, skip: {}, initialized: true };
    // Reattaching a saved context is read-only. Refreshing an old batch is an
    // explicit user action, rather than a side effect of creating/switching.
    states[id].initialized = true; states[id].watching = false;
    return true;
  }
  root.LiteratureUI = { render, start, snapshotContext, restoreContext, isBusy: () => Object.values(states).some(t => t.loading || t.watching || t.run?.status === 'running'), context: id => { if (Store.getState().modules.find(mod => mod.id === id)?.type !== 'literature-mining') return ''; const run = state(id).run; return run ? '当前文献获取状态：' + statusNames[run.status] + '；步骤：' + stageNames[run.stage] + '。待讨论问题：' + (run.questions || []).join('；') + '。对话只讨论，点击答复并继续才续跑。' : ''; } };
  Store.subscribe(render); render();
})(window);
