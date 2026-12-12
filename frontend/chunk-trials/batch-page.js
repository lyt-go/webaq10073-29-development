// 分包方案实测 · 批次办理页 UI
// 纯 DOM 渲染 + 事件委托；业务规则全部在 batch-store.js，实际请求由 batch-runner.js 去重。

import {
  BATCH_KEY,
  DEFAULT_OPERATOR,
  OPERATOR_PRESETS,
  ATTEMPT_STATUS_LABEL,
  createBatchStore,
} from './batch-store.js';
import { onSegmentPhase, runReport, runDigestScope, loadSegment } from './batch-runner.js';

const batchSection = document.querySelector('#batch-section');
const operatorInput = document.querySelector('#batch-operator-input');
const operatorSelect = document.querySelector('#batch-operator-select');
const createButton = document.querySelector('#batch-create-btn');
const createStatus = document.querySelector('#batch-create-status');
const actionStatus = document.querySelector('#batch-action-status');
const batchList = document.querySelector('#batch-list');
const workspace = document.querySelector('#batch-workspace');
const queryBar = document.querySelector('#batch-query-bar');
const queryPanel = document.querySelector('#batch-query-panel');
const queryTabs = [...document.querySelectorAll('[data-query]')];

const store = createBatchStore();
let selectedId = null;
let activeQuery = 'todos';
// 只跟踪第二段登记资料的阶段；第一段很快返回时不能覆盖第二段的在途状态。
let secondPhase = null;
let actionError = '';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const fmtTime = iso => {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
};

const shortId = id => (typeof id === 'string' ? `${id.slice(0, 18)}…` : '—');
const hashShort = hash => (hash ? hash.slice(0, 16) : '—');

function actorName() {
  return operatorInput.value.trim() || DEFAULT_OPERATOR;
}

function setActionStatus(message, isError = false) {
  actionError = isError ? message : '';
  actionStatus.textContent = message;
  actionStatus.dataset.kind = isError ? 'error' : 'info';
}

function requireBatch() {
  const batch = store.getBatch(selectedId);
  if (!batch) throw new Error('请先在批次列表中选择一个批次');
  return batch;
}

// ---- 异步试测驱动：所有摘要笔次共享 runner 内的同一份段请求 ----

async function runAttempt(batchId, attemptId) {
  try {
    store.markAttemptRunning(batchId, attemptId);
    const result = await runDigestScope();
    store.completeAttempt(batchId, attemptId, result);
  } catch (error) {
    store.failAttempt(batchId, attemptId, error?.message ?? String(error));
  }
}

function startBatchPipelines(batch) {
  // 第 1 项：分段体积报告（先发起两段登记资料加载）
  store.markReportRunning(batch.id);
  runReport()
    .then(result => store.completeReport(batch.id, result))
    .catch(error => {
      store.failReport?.(batch.id, error?.message ?? String(error));
    });
  // 第 2 项：旧摘要 D0 与报告并发等待同一版资料；撤回只改状态，晚到收口有 generation 守卫
  const initial = batch.digest.attempts[0];
  if (initial) runAttempt(batch.id, initial.id);
}

// ---- 渲染：批次列表 ----

function renderBatchList() {
  const state = store.getState();
  if (state.batches.length === 0) {
    batchList.innerHTML = '<li class="batch-list-empty" data-testid="batch-list-empty">还没有批次，提交后会在这里列出</li>';
    return;
  }
  batchList.innerHTML = state.batches.map(batch => {
    const reportDone = batch.report.status === 'completed';
    const signingCount = batch.signing ? 1 : 0;
    return `
      <li>
        <button type="button"
          class="batch-list-item ${batch.id === selectedId ? 'is-active' : ''}"
          data-action="select-batch"
          data-batch-id="${esc(batch.id)}"
          data-testid="batch-list-item"
          aria-current="${batch.id === selectedId}">
          <span class="batch-list-code" data-testid="batch-list-code">${esc(batch.code)}</span>
          <span class="batch-list-badge ${batch.status === 'completed' ? 'badge-signed' : 'badge-open'}" data-testid="batch-list-status">
            ${batch.status === 'completed' ? `已有效签发${signingCount ? ` · ${esc(batch.signing.code)}` : ''}` : '办理中'}
          </span>
          <span class="batch-list-meta">报告 ${reportDone ? '八条已固化' : '待完成'} · 摘要 ${batch.digest.attempts.length} 笔 · 创建人 ${esc(batch.creatorActor)}</span>
        </button>
      </li>`;
  }).join('');
}

// ---- 渲染：选中批次工作台 ----

function phaseBanner(batch) {
  const second = batch.secondRequest;
  if (secondPhase?.phase === 'request-start') {
    return `<p class="phase-line phase-waiting" data-testid="segment-phase">第二段登记资料（register-second.json）请求已发出但尚未返回；报告与各笔摘要共用这一份实际响应，不会重复请求。</p>`;
  }
  if (secondPhase?.phase === 'response-end') {
    const count = secondPhase.record?.observedCount ?? second?.observedCount ?? 1;
    return `<p class="phase-line phase-done" data-testid="segment-phase">第二段登记资料响应已返回；同一标签内该段实际资源请求 ${count} 次。</p>`;
  }
  if (second) {
    return `<p class="phase-line phase-done" data-testid="segment-phase">第二段真实请求已留痕：${esc(second.path)}${esc(second.query || '')}，本标签实测 ${second.observedCount ?? 1} 次。</p>`;
  }
  return `<p class="phase-line phase-idle" data-testid="segment-phase">提交批次后，这里显示第二段登记资料的真实请求阶段。</p>`;
}

function renderReportCard(batch) {
  const report = batch.report;
  const stateText = {
    accepted: '已受理，等待办理',
    running: '正在读取两段登记资料并整理八条…',
    completed: `已完成 · ${report.rows?.length ?? 0} 条（采用报告自己的八条）`,
    failed: '办理失败',
  }[report.status] ?? report.status;

  const rows = report.rows?.length
    ? `<ul class="report-rows" data-testid="report-rows">${report.rows.map(row => `<li data-testid="report-row">${esc(row)}</li>`).join('')}</ul>`
    : '<p class="muted">报告完成后，这里固定显示自己的八条结果与原始读数；之后撤回任何摘要都不会改动本报告。</p>';

  let reading = '';
  if (report.readings) {
    const r = report.readings;
    reading = `
      <p class="reading-line" data-testid="report-reading">
        原读数已固化：八条登记体积合计 <output>${r.rowBytesTotal ?? '—'} B</output>；
        两段登记资料 Resource Timing 传输合计 <output>${r.networkTransferBytes ?? 0} B</output>；
        报告试测编号 <code>${esc(report.runId ?? '—')}</code>
      </p>`;
    if (r.requests?.length) {
      reading += `
        <details class="request-details">
          <summary>报告采集到的实际请求（${r.requests.length} 段）</summary>
          <table class="request-table" data-testid="report-requests">
            <thead><tr><th>资源</th><th>发起方式</th><th>开始 ms</th><th>结束 ms</th><th>传输 B</th><th>响应体 B</th></tr></thead>
            <tbody>${r.requests.map(req => `<tr>
              <td><code>${esc(req.path)}${esc(req.query || '')}</code></td>
              <td>${esc(req.initiatorType ?? '—')}</td>
              <td>${req.start ?? '—'}</td><td>${req.finish ?? '—'}</td>
              <td>${req.transferBytes ?? 0}</td><td>${req.encodedBytes ?? 0}</td>
            </tr>`).join('')}</tbody>
          </table>
        </details>`;
    }
  }

  return `
    <section class="batch-card report-card" data-testid="batch-report" aria-labelledby="report-card-title">
      <h4 id="report-card-title">① 分段体积报告 <span class="card-recipe">table · 完整复核</span></h4>
      <p class="card-state" data-testid="report-state" data-status="${esc(report.status)}">${esc(stateText)}</p>
      ${rows}
      ${reading}
    </section>`;
}

function renderAttemptRow(batch, attempt) {
  const badge = ATTEMPT_STATUS_LABEL[attempt.status] ?? attempt.status;
  const isAdopted = attempt.status === 'adopted' || batch.adoptedAttemptId === attempt.id;
  const canOperate = batch.status === 'open';
  const actions = [];

  if (!isAdopted && (attempt.status === 'accepted' || attempt.status === 'running' || attempt.status === 'completed')) {
    const withdrawText = attempt.seq === 0 ? '撤回旧摘要' : '撤回该笔摘要';
    actions.push(`<button type="button" class="btn-small btn-warn"
      data-action="withdraw-attempt" data-attempt-id="${esc(attempt.id)}"
      data-reason="${attempt.seq === 0 ? '撤回旧摘要并重新提交' : '办理人撤回该笔摘要'}"
      data-testid="withdraw-attempt">${withdrawText}</button>`);
  }
  if (canOperate && attempt.status === 'completed') {
    actions.push(`<button type="button" class="btn-small btn-primary"
      data-action="adopt-attempt" data-attempt-id="${esc(attempt.id)}"
      data-testid="adopt-attempt">采用此摘要并办结本批</button>`);
  }
  if (canOperate && attempt.status === 'completed' && attempt.kind === 'relief') {
    actions.push(`<button type="button" class="btn-small"
      data-action="handover-attempt" data-attempt-id="${esc(attempt.id)}"
      data-testid="handover-attempt">明确交给${esc(attempt.actor)}办结本批</button>`);
  }
  if (!canOperate && attempt.status === 'not_adopted') {
    actions.push(`<button type="button" class="btn-small btn-warn"
      data-action="withdraw-attempt" data-attempt-id="${esc(attempt.id)}"
      data-reason="报告完成后撤回一笔未采用的摘要"
      data-testid="withdraw-unadopted">撤回这笔未采用摘要</button>`);
  }
  if (attempt.status === 'failed') {
    actions.push(`<button type="button" class="btn-small" data-action="retry-attempt" data-attempt-id="${esc(attempt.id)}" data-testid="retry-attempt">重新办理该摘要</button>`);
  }

  const rowsHtml = attempt.rows?.length
    ? `<div class="attempt-rows" data-testid="attempt-rows">${attempt.rows.map(row => `<div>${esc(row)}</div>`).join('')}</div>
       <p class="attempt-hash">SHA-256 <code data-testid="attempt-hash" title="${esc(attempt.digestHash ?? '')}">${esc(attempt.digestHash ?? '—')}</code></p>`
    : `<p class="muted">${attempt.status === 'withdrawn' ? '该笔已撤回；若晚到响应返回，结果只封存于原过程。' : '摘要计算结果尚未返回。'}</p>`;

  const lateHtml = attempt.lateResult
    ? `<p class="late-note" data-testid="attempt-late">晚到响应已于 ${fmtTime(attempt.lateResult.arrivedAt)} 返回并算出哈希 ${hashShort(attempt.lateResult.digestHash)}，但该笔已撤回，未恢复为有效件。</p>`
    : '';

  const processHtml = (attempt.process?.length ?? 0)
    ? `<details class="attempt-process">
         <summary>原过程（${attempt.process.length} 条记录 · 仅供追溯）</summary>
         <ul data-testid="attempt-process">${attempt.process.map(ev => `<li><time>${fmtTime(ev.at)}</time> ${esc(ev.message)}</li>`).join('')}</ul>
       </details>`
    : '';

  return `
    <li class="attempt-row status-${esc(attempt.status)}" data-testid="attempt-row"
        data-attempt-id="${esc(attempt.id)}" data-status="${esc(attempt.status)}" data-actor="${esc(attempt.actor)}">
      <div class="attempt-head">
        <strong class="attempt-label" data-testid="attempt-label">${esc(attempt.label)}</strong>
        <span class="attempt-actor">值班人：${esc(attempt.actor)}</span>
        <span class="attempt-badge badge-${esc(attempt.status)}" data-testid="attempt-status">${esc(badge)}</span>
      </div>
      <div class="attempt-meta">范围 ${esc(attempt.scope)} · 提交 ${fmtTime(attempt.acceptedAt)}${attempt.completedAt ? ` · 完成 ${fmtTime(attempt.completedAt)}` : ''} · 笔次编号 <code title="${esc(attempt.id)}">${esc(shortId(attempt.id))}</code></div>
      ${rowsHtml}
      ${lateHtml}
      ${actions.length ? `<div class="attempt-actions">${actions.join('')}</div>` : ''}
      ${processHtml}
    </li>`;
}

function renderDigestCard(batch) {
  const attempts = batch.digest.attempts;
  const claims = batch.digest.taskClaims;
  const latestClaim = claims.at(-1);
  const candidates = attempts.filter(a => a.status === 'completed');
  const canOperate = batch.status === 'open';
  // 路径 A 的默认对象：最近一笔已完成的原班重提；没有重提时退回首笔旧摘要。
  const pathAAttempt = [...attempts].reverse()
    .find(a => a.status === 'completed' && (a.kind === 'resubmit' || a.kind === 'initial')) ?? null;

  const claimText = claims.length
    ? `已领取 ${claims.length} 次；最近：${esc(latestClaim.actor)} 于 ${fmtTime(latestClaim.at)} 领取`
    : '尚未有人领取摘要任务';

  const handoverChoices = candidates.length
    ? `<div class="handover-choices" role="radiogroup" aria-label="选择另一位值班人的已完成摘要" data-testid="handover-choices">
        ${candidates.map(a => `
          <label class="handover-choice">
            <input type="radio" name="handover-target" value="${esc(a.id)}" data-testid="handover-target-option" data-attempt-id="${esc(a.id)}" data-actor="${esc(a.actor)}">
            <span><strong>${esc(a.label)}</strong> · ${esc(a.actor)} · 哈希 ${hashShort(a.digestHash)}${a.kind === 'relief' ? '（另一位值班人替补）' : '（原班重提）'}</span>
          </label>`).join('')}
      </div>
      <button type="button" class="btn-primary" data-action="handover-complete" data-testid="handover-complete">明确交给所选值班人办结本批</button>`
    : `<p class="muted" data-testid="handover-empty">两笔替补都实际完成相同范围摘要后，才能在此明确移交另一位值班人办结。</p>`;

  return `
    <section class="batch-card digest-card" data-testid="batch-digest" aria-labelledby="digest-card-title">
      <h4 id="digest-card-title">② 校验制品摘要 <span class="card-recipe">digest · 完整复核 · 相同范围 8 条</span></h4>
      <p class="card-state" data-testid="digest-task-status">${esc(claimText)}</p>
      ${phaseBanner(batch)}
      <ul class="attempt-list" data-testid="attempt-list">
        ${attempts.map(a => renderAttemptRow(batch, a)).join('')}
      </ul>

      ${canOperate ? `
      <div class="digest-actions" data-testid="digest-actions">
        <div class="digest-action-row">
          <button type="button" class="btn-primary" data-action="resubmit" data-testid="resubmit-digest">撤回旧摘要后重新提交（原班重提）</button>
          <button type="button" class="btn" data-action="claim" data-testid="claim-digest">领取摘要任务（当前值班人）</button>
          <button type="button" class="btn" data-action="submit-replacement" data-testid="submit-replacement">另行领取并提交替补摘要（当前值班人）</button>
        </div>
        ${pathAAttempt ? `
        <div class="resolve-block path-a" data-testid="resolve-path-a">
          <h5>办结路径 A · 由原班继续</h5>
          <p class="muted">${pathAAttempt.kind === 'initial'
            ? `采用原班首笔摘要 ${esc(pathAAttempt.label)}（${esc(pathAAttempt.actor)}）直接签发批次。`
            : `接手人可让原班的重提 ${esc(pathAAttempt.label)}（${esc(pathAAttempt.actor)}）继续办结本批；另一笔替补保留为「未采用」。`}</p>
          <button type="button" class="btn-primary" data-action="adopt-attempt" data-attempt-id="${esc(pathAAttempt.id)}" data-testid="complete-original">${pathAAttempt.kind === 'initial' ? '采用原班首笔摘要并办结本批' : '让原班的重提继续办结本批'}</button>
        </div>` : ''}
        <div class="handover-block" data-testid="handover-block">
          <h5>批次办理页 · 明确移交（路径 B）</h5>
          <p class="muted">也可在此选择另一位值班人的已完成替补并移交办结，原重提将保留为「未采用」；或直接点替补笔次上的「明确交给…办结本批」。</p>
          ${handoverChoices}
        </div>
      </div>` : `<p class="closed-note" data-testid="digest-closed">批次已有效签发办结，摘要办理入口关闭；未采用笔次仍可撤回并在撤回查询中追溯。</p>`}
    </section>`;
}

function renderReceipt(batch) {
  const signing = batch.signing;
  if (!signing) {
    return `<section class="batch-card receipt-card receipt-pending" data-testid="batch-receipt" hidden>
      <h4>批次回执</h4><p class="muted">批次办结并有效签发后，这里出具批次回执。</p>
    </section>`;
  }
  const second = signing.secondRequest;
  const modeText = {
    initial: '采用首笔旧摘要，直接办结本批',
    'original-resubmit': '接手人让原班的重提继续办结本批（原重提采用）',
    'handover-relief': '接手人从批次办理页明确交给另一位值班人办结（替补采用，原重提保留为未采用）',
  }[signing.mode] ?? signing.mode;

  const secondText = second
    ? `GET ${esc(second.path)}${esc(second.query || '')} · 发起方式 ${esc(second.initiatorType ?? 'module')} · 段内开始 ${second.start ?? '—'} ms / 结束 ${second.finish ?? '—'} ms · 传输 ${second.transferBytes ?? 0} B · 响应体 ${second.encodedBytes ?? 0} B · 同一标签该段实测资源请求 ${second.observedCount ?? 1} 次${second.reusedModuleCache ? '（模块映射复用）' : ''}`
    : '未采集到第二段请求记录';

  return `
    <section class="batch-card receipt-card" data-testid="batch-receipt" data-signing-id="${esc(signing.id)}" aria-labelledby="receipt-title">
      <h4 id="receipt-title">批次回执 <span class="receipt-code" data-testid="receipt-code">${esc(batch.code)} · 有效签发编号 ${esc(signing.code)}</span></h4>
      <dl class="receipt-dl">
        <dt>批次</dt><dd data-testid="receipt-batch">${esc(batch.code)}（提交 ${fmtTime(batch.createdAt)}）</dd>
        <dt>实际负责签发的人</dt><dd><strong data-testid="receipt-signer">${esc(signing.signerActor)}</strong><span class="muted">（采用摘要的提交值班人；办结操作人：${esc(signing.closedBy)}）</span></dd>
        <dt>采用了哪笔摘要</dt><dd data-testid="receipt-adopted-digest">
          <span>${esc(signing.adoptedAttempt.label)} · 值班人 ${esc(signing.adoptedAttempt.actor)} · 范围 ${esc(signing.adoptedAttempt.scope)}</span>
          <code data-testid="adopted-attempt-id">${esc(signing.adoptedAttempt.id)}</code>
          <span class="receipt-hash">SHA-256 <code>${esc(signing.adoptedAttempt.digestHash ?? '—')}</code></span>
        </dd>
        <dt>办结路径</dt><dd data-testid="receipt-mode">${esc(modeText)}${signing.handover ? `<br>移交记录：${esc(signing.handover.message)}（${fmtTime(signing.handover.at)}）` : ''}</dd>
        <dt>真实的第二段请求</dt><dd data-testid="receipt-second-request" class="second-request">${secondText}</dd>
        <dt>分段体积报告</dt><dd data-testid="receipt-report">报告试测编号 <code>${esc(signing.report.runId ?? '—')}</code> · 八条结果与原读数固化，未受撤回/替补影响</dd>
        <dt>有效签发编号</dt><dd><code data-testid="receipt-signing-id">${esc(signing.id)}</code></dd>
      </dl>
      <ol class="receipt-report-rows" data-testid="receipt-report-rows">${(signing.report.rows ?? []).map(row => `<li>${esc(row)}</li>`).join('')}</ol>
      <div class="receipt-actions">
        <button type="button" class="btn" data-action="download-receipt" data-testid="download-batch-receipt">下载批次回执 JSON</button>
      </div>
    </section>`;
}

function renderEvents(batch) {
  return `
    <section class="batch-card events-card" data-testid="batch-events" aria-labelledby="events-title">
      <h4 id="events-title">批次过程记录（含原过程追溯）</h4>
      <ol class="events-list">${batch.events.map(ev => `
        <li data-testid="batch-event" data-type="${esc(ev.type)}"><time>${fmtTime(ev.at)}</time> <span>${esc(ev.message)}</span></li>`).join('')}
      </ol>
    </section>`;
}

function renderWorkspace() {
  const state = store.getState();
  let batch = selectedId ? store.getBatch(selectedId) : null;
  if (!batch) {
    batch = state.batches.at(-1) ?? null;
    if (batch) selectedId = batch.id;
  }
  if (!batch) {
    workspace.innerHTML = `<p class="batch-empty" data-testid="batch-empty">还没有批次。保持「完整复核」模式，选择当前值班人后点击「按完整模式提交一批（报告 + 摘要）」。</p>`;
    return;
  }
  workspace.innerHTML = `
    <article class="batch-card batch-workspace-card" data-testid="batch-card" data-batch-id="${esc(batch.id)}" data-status="${esc(batch.status)}">
      <header class="batch-header">
        <h3>批次 <span data-testid="batch-code">${esc(batch.code)}</span></h3>
        <span class="batch-status-badge ${batch.status === 'completed' ? 'badge-signed' : 'badge-open'}" data-testid="batch-status-badge">
          ${batch.status === 'completed' ? `已办结 · 仅一笔有效签发 ${esc(batch.signing?.code ?? '')}` : '办理中'}
        </span>
        <span class="batch-header-meta">创建人/原班：${esc(batch.creatorActor)} · 模式：${esc(batch.variantLabel)} · 两项逐项对应本次试测</span>
      </header>
      ${actionError ? `<p class="action-error" role="alert" data-testid="batch-action-error">${esc(actionError)}</p>` : ''}
      ${renderReportCard(batch)}
      ${renderDigestCard(batch)}
      ${renderReceipt(batch)}
      ${renderEvents(batch)}
    </article>`;
}

// ---- 渲染：分类查询 ----

function renderQueryTabs() {
  for (const tab of queryTabs) {
    const active = tab.dataset.query === activeQuery;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }
}

function renderQueryPanel() {
  if (activeQuery === 'todos') {
    const todos = store.listTodos();
    queryPanel.innerHTML = todos.length
      ? `<ul class="query-list" data-testid="todo-list">${todos.map(todo => `
          <li class="query-row todo-row" data-testid="todo-row">
            <span class="query-text">${esc(todo.text)}</span>
            <button type="button" class="btn-small" data-action="open-batch" data-batch-id="${esc(todo.batchId)}" data-testid="todo-open">打开批次办理页</button>
          </li>`).join('')}</ul>`
      : `<p class="query-empty" data-testid="todo-empty">没有待办事项：所有批次均已办结，或尚未提交批次。</p>`;
    return;
  }
  if (activeQuery === 'withdrawals') {
    const records = store.listWithdrawals();
    queryPanel.innerHTML = records.length
      ? `<ul class="query-list" data-testid="withdrawal-list">${records.map(wd => `
          <li class="query-row withdrawal-row" data-testid="withdrawal-row" data-withdrawal-id="${esc(wd.id)}">
            <div class="query-main">
              <strong>${esc(wd.batchCode)}</strong> · ${esc(wd.attemptLabel)}（<code>${esc(wd.attemptId)}</code>）
              <span class="query-tag">已撤回</span>
            </div>
            <div class="query-meta">${esc(wd.actor)} 于 ${fmtTime(wd.at)} 撤回；原因：${esc(wd.reason)}；撤回前状态：${esc(ATTEMPT_STATUS_LABEL[wd.priorStatus] ?? wd.priorStatus)}${wd.batchCompleted ? '；撤回发生在批次办结之后' : ''}</div>
            <button type="button" class="btn-small" data-action="open-batch" data-batch-id="${esc(wd.batchId)}" data-testid="withdrawal-open">查看原过程</button>
          </li>`).join('')}</ul>`
      : `<p class="query-empty" data-testid="withdrawal-empty">还没有撤回记录。已撤回的旧摘要只能从这里和对应批次的原过程查询。</p>`;
    return;
  }
  const signings = store.listSignings();
  queryPanel.innerHTML = signings.length
    ? `<ul class="query-list" data-testid="signing-list">${signings.map(signing => `
        <li class="query-row signing-row" data-testid="signing-row" data-signing-id="${esc(signing.id)}">
          <div class="query-main">
            <strong>${esc(signing.code)}</strong> · 批次 ${esc(signing.batchCode)}
            <span class="query-tag tag-signed">有效签发</span>
          </div>
          <div class="query-meta">实际负责签发人：<strong data-testid="signing-row-signer">${esc(signing.signerActor)}</strong> · 采用 ${esc(signing.adoptedAttempt.label)}（<code>${esc(signing.adoptedAttempt.id)}</code>） · ${fmtTime(signing.at)}</div>
          <button type="button" class="btn-small" data-action="open-batch" data-batch-id="${esc(signing.batchId)}" data-testid="signing-open">查看批次回执</button>
        </li>`).join('')}</ul>`
    : `<p class="query-empty" data-testid="signing-empty">还没有有效签发。批次被采用并办结后，只会在这里出现一笔有效签发。</p>`;
}

function render() {
  renderQueryTabs();
  renderBatchList();
  renderWorkspace();
  renderQueryPanel();
}

// ---- 事件绑定 ----

operatorSelect.addEventListener('change', () => {
  operatorInput.value = operatorSelect.value;
  setActionStatus('');
});
operatorInput.addEventListener('input', () => {
  if (OPERATOR_PRESETS.includes(operatorInput.value)) operatorSelect.value = operatorInput.value;
});

createButton.addEventListener('click', () => {
  setActionStatus('');
  const batch = store.createBatch({ actor: actorName() });
  selectedId = batch.id;
  secondPhase = null;
  createStatus.textContent = `已提交批次 ${batch.code}：分段体积报告与校验制品摘要两项均已受理（完整模式）`;
  render();
  startBatchPipelines(batch);
});

queryBar.addEventListener('click', event => {
  const tab = event.target.closest('[data-query]');
  if (!tab) return;
  activeQuery = tab.dataset.query;
  renderQueryTabs();
  renderQueryPanel();
});

batchSection.addEventListener('click', async event => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  try {
    switch (action) {
      case 'select-batch':
      case 'open-batch': {
        selectedId = button.dataset.batchId || selectedId;
        setActionStatus('');
        render();
        workspace.scrollIntoView({ block: 'start', behavior: 'instant' });
        break;
      }
      case 'claim': {
        const batch = requireBatch();
        store.claimDigestTask(batch.id, { actor: actorName() });
        setActionStatus(`已由「${actorName()}」领取批次 ${batch.code} 的摘要办理任务`);
        break;
      }
      case 'resubmit': {
        const batch = requireBatch();
        const attempt = store.resubmitDigest(batch.id, { actor: actorName() });
        setActionStatus(`已重新提交 ${attempt.label}（${attempt.actor}）；所有笔次共用同一份第二段实际响应`);
        await runAttempt(batch.id, attempt.id);
        break;
      }
      case 'submit-replacement': {
        const batch = requireBatch();
        const attempt = store.submitReplacement(batch.id, { actor: actorName() });
        setActionStatus(`「${attempt.actor}」已另行领取并提交替补 ${attempt.label}，等待第二段响应`);
        await runAttempt(batch.id, attempt.id);
        break;
      }
      case 'withdraw-attempt':
      case 'withdraw-unadopted': {
        const batch = requireBatch();
        const record = store.withdrawAttempt(batch.id, button.dataset.attemptId, {
          actor: actorName(),
          reason: button.dataset.reason || '办理人撤回该笔摘要',
        });
        setActionStatus(`已撤回 ${record.attemptLabel}；该笔仅保留在原过程与撤回查询中`);
        break;
      }
      case 'retry-attempt': {
        const batch = requireBatch();
        const attemptId = button.dataset.attemptId;
        setActionStatus('正在重新办理该摘要…');
        await runAttempt(batch.id, attemptId);
        break;
      }
      case 'adopt-attempt': {
        const batch = requireBatch();
        const signing = store.adoptAndComplete(batch.id, button.dataset.attemptId, { actor: actorName() });
        setActionStatus(`批次 ${signing.batchCode} 已办结：实际签发人 ${signing.signerActor}，采用 ${signing.adoptedAttempt.label}，有效签发 ${signing.code}（全批仅一笔）`);
        break;
      }
      case 'handover-attempt': {
        const batch = requireBatch();
        const signing = store.handoverAndComplete(batch.id, button.dataset.attemptId, { actor: actorName() });
        setActionStatus(`已明确移交「${signing.signerActor}」办结本批并采用其摘要；原重提保留为未采用，全批仅一笔有效签发`);
        break;
      }
      case 'handover-complete': {
        const batch = requireBatch();
        const checked = workspace.querySelector('input[name="handover-target"]:checked');
        if (!checked) throw new Error('请先在移交选项中明确选择另一位值班人的某笔已完成摘要');
        const signing = store.handoverAndComplete(batch.id, checked.value, { actor: actorName() });
        setActionStatus(`已明确移交「${signing.signerActor}」办结本批并采用其摘要；原班重提保留为未采用，全批仅一笔有效签发`);
        break;
      }
      case 'download-receipt': {
        const batch = requireBatch();
        const payload = { kind: 'chunk-batch-receipt', exportedAt: new Date().toISOString(), batch };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `chunk-batch-${batch.code}.json`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        break;
      }
      default:
        break;
    }
  } catch (error) {
    setActionStatus(`办理未生效：${error?.message ?? String(error)}`, true);
  }
});

onSegmentPhase(phase => {
  if (phase.segment !== 'second') return;
  secondPhase = phase;
  if (store.getState().batches.some(b => b.id === selectedId)) renderWorkspace();
});

store.subscribe(() => render());

// 其他标签页写入同一账本时同步视图。
window.addEventListener('storage', event => {
  if (event.key === BATCH_KEY) store.reload();
});

// 自动化核对入口（只读状态 + 运行器），不参与正常办理。
window.chunkBatchDesk = {
  store,
  runner: { runReport, runDigestScope, onSegmentPhase, loadSegment },
  get selectedId() { return selectedId; },
};

render();
