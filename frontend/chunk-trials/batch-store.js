// 分包方案实测 · 批次办理本地数据层
// 一个批次固定包含两项当次试测：分段体积报告（table / detail）与校验制品摘要（digest / detail）。
// 所有状态流转都集中在本模块，UI 只负责渲染与调用，便于在浏览器与 Node 中核对规则。

export const BATCH_KEY = 'bundle-audit-desk:chunk-batches-v1';
export const LEGACY_TRIALS_KEY = 'bundle-audit-desk:chunk-trials';
export const DEFAULT_OPERATOR = '原班值班员';

export const OPERATOR_PRESETS = ['原班值班员', '另一位值班人', '接手人'];

export const ATTEMPT_STATUS = {
  ACCEPTED: 'accepted', // 已受理，尚未开始计算
  RUNNING: 'running', // 正在等待登记资料 / 计算摘要
  COMPLETED: 'completed', // 摘要实际计算完成（同范围候选）
  WITHDRAWN: 'withdrawn', // 已撤回（含晚到响应也不能复活）
  NOT_ADOPTED: 'not_adopted', // 批次已采用另一笔，本笔保留为未采用
  ADOPTED: 'adopted', // 被批次回执采用
  FAILED: 'failed',
};

export const ATTEMPT_STATUS_LABEL = {
  accepted: '已受理',
  running: '办理中',
  completed: '已完成',
  withdrawn: '已撤回',
  not_adopted: '未采用',
  adopted: '已采用',
  failed: '办理失败',
};

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

export function uid(prefix) {
  const rand = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function nowIso() {
  return new Date().toISOString();
}

function dayStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function freshState() {
  return { version: 1, seq: 0, batches: [], withdrawals: [], signings: [] };
}

function readState(backend) {
  try {
    const raw = backend.getItem(BATCH_KEY);
    if (!raw) return freshState();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.batches)) return freshState();
    return {
      version: 1,
      seq: Number.isInteger(parsed.seq) ? parsed.seq : parsed.batches.length,
      batches: parsed.batches,
      withdrawals: Array.isArray(parsed.withdrawals) ? parsed.withdrawals : [],
      signings: Array.isArray(parsed.signings) ? parsed.signings : [],
    };
  } catch {
    return freshState();
  }
}

function attemptLabel(attempt) {
  const n = attempt.seq + 1;
  if (attempt.kind === 'initial') return `旧摘要 D${attempt.seq}（第 ${n} 笔）`;
  if (attempt.kind === 'resubmit') return `原班重提 R${attempt.seq}（第 ${n} 笔）`;
  if (attempt.kind === 'relief') return `替补摘要 R${attempt.seq}（第 ${n} 笔）`;
  return `摘要第 ${n} 笔`;
}

export function createBatchStore(storage) {
  const backend = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : memoryStorage());
  let state = readState(backend);
  const listeners = new Set();

  function persist() {
    try {
      backend.setItem(BATCH_KEY, JSON.stringify(state));
    } catch {
      // 存储空间不足等情况不阻断办理；内存状态仍然有效。
    }
  }

  function emit() {
    persist();
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // 单个渲染订阅失败不影响状态流转。
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function reload() {
    state = readState(backend);
    for (const listener of listeners) listener(state);
  }

  function getState() {
    return state;
  }

  function getBatch(batchId) {
    return state.batches.find(batch => batch.id === batchId) ?? null;
  }

  function addEvent(batch, type, message, detail = {}) {
    const event = { id: uid('ev'), at: nowIso(), type, message, ...detail };
    batch.events.push(event);
    batch.updatedAt = event.at;
    return event;
  }

  // 与既有单项试测数据层保持同一形状，批次中的两项试测也在原记录里留痕、可逐项对应。
  function appendLegacyRun(run) {
    try {
      const raw = backend.getItem(LEGACY_TRIALS_KEY);
      const list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) return;
      list.push(run);
      backend.setItem(LEGACY_TRIALS_KEY, JSON.stringify(list));
    } catch {
      // 旧数据键不可写时忽略，批次账本本身已完整。
    }
  }

  function currentActor(actor) {
    const name = typeof actor === 'string' ? actor.trim() : '';
    return name || DEFAULT_OPERATOR;
  }

  function createBatch({ actor = DEFAULT_OPERATOR } = {}) {
    const operator = currentActor(actor);
    state.seq += 1;
    const at = nowIso();
    const code = `PC-${dayStamp()}-${String(state.seq).padStart(4, '0')}`;
    const batchId = uid('batch');
    const d0 = {
      id: uid('att'),
      seq: 0,
      kind: 'initial',
      label: attemptLabel({ seq: 0, kind: 'initial' }),
      actor: operator,
      scope: 'detail-8',
      status: ATTEMPT_STATUS.ACCEPTED,
      createdAt: at,
      acceptedAt: at,
      runningAt: null,
      completedAt: null,
      withdrawnAt: null,
      rows: null,
      digestHash: null,
      recordCount: null,
      inputBytes: null,
      runId: null,
      withdrawalId: null,
      lateResult: null,
      process: [],
    };
    d0.process.push({ id: uid('ev'), at, type: 'accepted', message: `摘要受理（${operator} 提交，完整范围 8 条记录）` });

    const batch = {
      id: batchId,
      code,
      createdAt: at,
      updatedAt: at,
      creatorActor: operator,
      variant: 'detail',
      variantLabel: '完整复核',
      status: 'open', // open = 办理中；completed = 已有效签发办结
      report: {
        role: 'table',
        recipe: 'table',
        label: '分段体积报告',
        status: ATTEMPT_STATUS.ACCEPTED,
        rows: null,
        readings: null,
        runId: null,
        completedAt: null,
      },
      digest: {
        role: 'digest',
        recipe: 'digest',
        label: '校验制品摘要',
        scope: 'detail-8',
        attempts: [d0],
        taskClaims: [],
      },
      secondRequest: null,
      segmentRequests: null,
      adoptedAttemptId: null,
      signingId: null,
      signing: null,
      handover: null,
      closedBy: null,
      events: [],
    };

    addEvent(batch, 'batch-created', `批次 ${code} 已提交：先办分段体积报告，再办完整校验制品摘要（同一版两段登记资料）`, { actor: operator });
    addEvent(batch, 'item-accepted', '第 1 项「分段体积报告」已受理，逐项对应当次 table / 完整复核试测', { item: 'report' });
    addEvent(batch, 'item-accepted', `第 2 项「校验制品摘要」旧摘要 ${d0.label} 已受理，逐项对应当次 digest / 完整复核试测`, { item: 'digest', attemptId: d0.id });

    state.batches.push(batch);
    emit();
    return batch;
  }

  function findAttempt(batch, attemptId) {
    return batch.digest.attempts.find(attempt => attempt.id === attemptId) ?? null;
  }

  function markReportRunning(batchId) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    if (batch.report.status === ATTEMPT_STATUS.ACCEPTED) {
      batch.report.status = ATTEMPT_STATUS.RUNNING;
      addEvent(batch, 'report-running', '分段体积报告开始读取两段登记资料并整理八条读数');
      emit();
    }
    return batch.report;
  }

  function completeReport(batchId, result) {
    const batch = getBatch(batchId);
    if (!batch) return null;
    if (batch.report.status === ATTEMPT_STATUS.COMPLETED) return batch.report;
    const at = nowIso();
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    const readings = result?.readings ?? null;
    const runId = uid('run');
    batch.report.status = ATTEMPT_STATUS.COMPLETED;
    batch.report.rows = rows;
    batch.report.readings = readings;
    batch.report.runId = runId;
    batch.report.completedAt = at;
    if (result?.segmentRequests) batch.segmentRequests = result.segmentRequests;
    if (result?.secondRequest) batch.secondRequest = result.secondRequest;
    addEvent(batch, 'report-completed', `分段体积报告完成：仍采用自己的 ${rows.length} 条结果，原读数已固化，后续撤回摘要不影响本报告`, {
      rowsCount: rows.length,
      runId,
    });
    appendLegacyRun({
      id: runId,
      batchId: batch.id,
      batchCode: batch.code,
      batchRole: 'report',
      recipe: 'table',
      variant: 'detail',
      rows,
      resources: (readings?.requests ?? []).map(r => ({
        url: r.path + (r.query ?? ''),
        start: r.start ?? 0,
        finish: r.finish ?? 0,
        transferBytes: r.transferBytes ?? 0,
        encodedBytes: r.encodedBytes ?? 0,
      })),
      transferBytes: readings?.networkTransferBytes ?? 0,
      rowBytesTotal: readings?.rowBytesTotal ?? null,
      createdAt: at,
    });
    emit();
    return batch.report;
  }

  function failReport(batchId, message) {
    const batch = getBatch(batchId);
    if (!batch || batch.report.status === ATTEMPT_STATUS.COMPLETED) return;
    batch.report.status = ATTEMPT_STATUS.FAILED;
    addEvent(batch, 'report-failed', `分段体积报告办理失败：${message || '未知错误'}`);
    emit();
  }

  function markAttemptRunning(batchId, attemptId) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    const attempt = findAttempt(batch, attemptId);
    if (!attempt) throw new Error('摘要笔次不存在');
    if (attempt.status === ATTEMPT_STATUS.ACCEPTED) {
      attempt.status = ATTEMPT_STATUS.RUNNING;
      attempt.runningAt = nowIso();
      attempt.process.push({ id: uid('ev'), at: attempt.runningAt, type: 'running', message: '开始等待同一版两段登记资料并计算 SHA-256 摘要' });
      addEvent(batch, 'digest-running', `${attempt.label} 开始办理（${attempt.actor}）`, { attemptId: attempt.id });
      emit();
    }
    return attempt;
  }

  // 摘要计算返回时的统一收口：已撤回的笔次只记录晚到结果，绝不恢复为有效件。
  function completeAttempt(batchId, attemptId, result) {
    const batch = getBatch(batchId);
    if (!batch) return null;
    const attempt = findAttempt(batch, attemptId);
    if (!attempt) return null;
    const at = nowIso();

    if (attempt.status === ATTEMPT_STATUS.WITHDRAWN) {
      attempt.lateResult = {
        rows: result?.rows ?? null,
        digestHash: result?.hash ?? null,
        recordCount: result?.recordCount ?? null,
        arrivedAt: at,
      };
      attempt.process.push({
        id: uid('ev'),
        at,
        type: 'late-response-ignored',
        message: '第二段响应晚到，摘要虽已算出，但该笔此前已撤回：仅留在原过程可查，不恢复为有效摘要',
      });
      addEvent(batch, 'late-response-ignored', `${attempt.label} 的晚到响应被忽略，已撤回旧摘要不复活`, {
        attemptId: attempt.id,
        digestHash: result?.hash ?? null,
      });
      if (result?.secondRequest && !batch.secondRequest) batch.secondRequest = result.secondRequest;
      emit();
      return { ignored: true, attempt };
    }

    if (attempt.status === ATTEMPT_STATUS.COMPLETED) return { ignored: false, attempt };
    if (attempt.status === ATTEMPT_STATUS.ADOPTED || attempt.status === ATTEMPT_STATUS.NOT_ADOPTED) {
      return { ignored: false, attempt };
    }

    const runId = uid('run');
    attempt.status = ATTEMPT_STATUS.COMPLETED;
    attempt.completedAt = at;
    attempt.rows = result?.rows ?? null;
    attempt.digestHash = result?.hash ?? null;
    attempt.recordCount = result?.recordCount ?? (Array.isArray(result?.rows) ? Number(String(result.rows[0] ?? '').split(' ')[0]) : null);
    attempt.inputBytes = result?.inputBytes ?? null;
    attempt.runId = runId;
    attempt.process.push({
      id: uid('ev'),
      at,
      type: 'completed',
      message: `摘要实际完成：${attempt.recordCount} 条记录，范围 ${attempt.scope}，SHA-256 ${attempt.digestHash ?? ''}`,
    });
    addEvent(batch, 'digest-completed', `${attempt.label} 已实际完成相同范围摘要（${attempt.recordCount} 条，哈希 ${attempt.digestHash ?? '—'}）`, {
      attemptId: attempt.id,
      actor: attempt.actor,
      digestHash: attempt.digestHash,
    });
    if (result?.secondRequest) batch.secondRequest = result.secondRequest;
    if (result?.segmentRequests) batch.segmentRequests = result.segmentRequests;

    appendLegacyRun({
      id: runId,
      batchId: batch.id,
      batchCode: batch.code,
      batchRole: 'digest',
      attemptId: attempt.id,
      recipe: 'digest',
      variant: 'detail',
      rows: attempt.rows,
      resources: (result?.segmentRequests ?? []).map(r => ({
        url: r.path + (r.query ?? ''),
        start: r.start ?? 0,
        finish: r.finish ?? 0,
        transferBytes: r.transferBytes ?? 0,
        encodedBytes: r.encodedBytes ?? 0,
      })),
      transferBytes: (result?.segmentRequests ?? []).reduce((sum, r) => sum + (r.transferBytes ?? 0), 0),
      digestHash: attempt.digestHash,
      createdAt: at,
    });
    emit();
    return { ignored: false, attempt };
  }

  function failAttempt(batchId, attemptId, message) {
    const batch = getBatch(batchId);
    if (!batch) return;
    const attempt = findAttempt(batch, attemptId);
    if (!attempt || attempt.status === ATTEMPT_STATUS.WITHDRAWN) return;
    attempt.status = ATTEMPT_STATUS.FAILED;
    attempt.process.push({ id: uid('ev'), at: nowIso(), type: 'failed', message: message || '摘要办理失败' });
    addEvent(batch, 'digest-failed', `${attempt.label} 办理失败：${message || '未知错误'}`, { attemptId: attempt.id });
    emit();
  }

  function withdrawAttempt(batchId, attemptId, { actor, reason } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    const attempt = findAttempt(batch, attemptId);
    if (!attempt) throw new Error('摘要笔次不存在');
    if (attempt.status === ATTEMPT_STATUS.ADOPTED || (batch.signingId && batch.adoptedAttemptId === attempt.id)) {
      throw new Error('已采用并据以有效签发的摘要不能撤回');
    }
    if (attempt.status === ATTEMPT_STATUS.WITHDRAWN) {
      return state.withdrawals.find(w => w.attemptId === attempt.id) ?? null;
    }

    const operator = currentActor(actor);
    const at = nowIso();
    const record = {
      id: uid('wd'),
      at,
      batchId: batch.id,
      batchCode: batch.code,
      attemptId: attempt.id,
      attemptSeq: attempt.seq,
      attemptLabel: attempt.label,
      kind: attempt.kind,
      actor: operator,
      reason: (reason || '办理人撤回该笔摘要').trim(),
      priorStatus: attempt.status,
      digestHash: attempt.digestHash,
      scope: attempt.scope,
      batchCompleted: batch.status === 'completed',
    };
    attempt.status = ATTEMPT_STATUS.WITHDRAWN;
    attempt.withdrawnAt = at;
    attempt.withdrawalId = record.id;
    attempt.process.push({ id: uid('ev'), at, type: 'withdrawn', message: `${operator} 撤回该摘要：${record.reason}` });
    state.withdrawals.push(record);
    addEvent(batch, 'digest-withdrawn', `${attempt.label} 已由 ${operator} 撤回（${record.reason}）；该笔只能在原过程中查询`, {
      attemptId: attempt.id,
      withdrawalId: record.id,
      actor: operator,
    });
    emit();
    return record;
  }

  function claimDigestTask(batchId, { actor, attemptId } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    const operator = currentActor(actor);
    const at = nowIso();
    const claim = { id: uid('claim'), at, actor: operator, attemptId: attemptId ?? null };
    batch.digest.taskClaims.push(claim);
    addEvent(batch, 'digest-claimed', `${operator} 已另行领取该批次的摘要办理任务`, { claimId: claim.id, actor: operator });
    emit();
    return claim;
  }

  function addAttempt(batch, { kind, actor, parentAttemptId, note }) {
    const operator = currentActor(actor);
    const seq = batch.digest.attempts.reduce((max, a) => Math.max(max, a.seq), -1) + 1;
    const at = nowIso();
    const attempt = {
      id: uid('att'),
      seq,
      kind,
      label: attemptLabel({ seq, kind }),
      actor: operator,
      scope: 'detail-8',
      status: ATTEMPT_STATUS.ACCEPTED,
      createdAt: at,
      acceptedAt: at,
      runningAt: null,
      completedAt: null,
      withdrawnAt: null,
      rows: null,
      digestHash: null,
      recordCount: null,
      inputBytes: null,
      runId: null,
      withdrawalId: null,
      lateResult: null,
      parentAttemptId: parentAttemptId ?? null,
      note: note ?? null,
      process: [{ id: uid('ev'), at, type: 'accepted', message: `${operator} 提交${kind === 'relief' ? '替补' : '重提'}摘要（完整范围 8 条记录）` }],
    };
    batch.digest.attempts.push(attempt);
    return attempt;
  }

  // 原班在撤回旧摘要后重新提交一笔（R1）。
  function resubmitDigest(batchId, { actor, parentAttemptId } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    if (batch.status === 'completed') throw new Error('批次已办结，不能再重提摘要');
    const parent = batch.digest.attempts.find(a => a.id === parentAttemptId)
      ?? [...batch.digest.attempts].reverse().find(a => a.status === ATTEMPT_STATUS.WITHDRAWN)
      ?? batch.digest.attempts[0];
    const attempt = addAttempt(batch, { kind: 'resubmit', actor, parentAttemptId: parent?.id });
    addEvent(batch, 'digest-resubmitted', `原班重新提交 ${attempt.label}（操作人 ${attempt.actor}），与替补共用同一份第二段实际响应`, {
      attemptId: attempt.id,
      parentAttemptId: parent?.id ?? null,
      actor: attempt.actor,
    });
    emit();
    return attempt;
  }

  // 另一位值班人另行领取并提交的替补（R2）。
  function submitReplacement(batchId, { actor } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    if (batch.status === 'completed') throw new Error('批次已办结，不能再提交替补');
    const operator = currentActor(actor);
    const alreadyClaimed = batch.digest.taskClaims.some(c => c.actor === operator);
    if (!alreadyClaimed) {
      batch.digest.taskClaims.push({ id: uid('claim'), at: nowIso(), actor: operator, attemptId: null, via: 'replacement-submit' });
    }
    const attempt = addAttempt(batch, { kind: 'relief', actor: operator });
    addEvent(batch, 'digest-replacement', `${operator} 另行领取并提交替补 ${attempt.label}，等待同一份第二段实际响应`, {
      attemptId: attempt.id,
      actor: operator,
    });
    emit();
    return attempt;
  }

  function buildSigning(batch, attempt, { actor, closedBy, mode, handover }) {
    const at = nowIso();
    state.seq += 1;
    const signing = {
      id: uid('sign'),
      code: `QZ-${dayStamp()}-${String(state.seq).padStart(4, '0')}`,
      at,
      batchId: batch.id,
      batchCode: batch.code,
      mode, // original-resubmit | handover-relief | initial
      closedBy: currentActor(closedBy ?? actor),
      signerActor: attempt.actor, // 实际负责签发的人 = 被采用摘要的提交人
      adoptedAttemptId: attempt.id,
      adoptedAttempt: {
        id: attempt.id,
        seq: attempt.seq,
        kind: attempt.kind,
        label: attempt.label,
        actor: attempt.actor,
        scope: attempt.scope,
        rows: attempt.rows,
        digestHash: attempt.digestHash,
        recordCount: attempt.recordCount,
        inputBytes: attempt.inputBytes,
        runId: attempt.runId,
      },
      report: {
        runId: batch.report.runId,
        rows: batch.report.rows ?? [],
        readings: batch.report.readings ?? null,
      },
      secondRequest: batch.secondRequest ?? null,
      segmentRequests: batch.segmentRequests ?? null,
      handover: handover ?? null,
    };
    return signing;
  }

  function finalizeBatch(batch, attempt, options) {
    if (batch.status === 'completed' || batch.signingId) {
      throw new Error('本批已经有效签发办结，不能让任何替补再完成一次本批');
    }
    if (!attempt) throw new Error('请选择一笔已实际完成的摘要');
    if (attempt.status !== ATTEMPT_STATUS.COMPLETED) {
      throw new Error(`该摘要尚未实际完成（当前状态：${ATTEMPT_STATUS_LABEL[attempt.status] ?? attempt.status}），不能采用办结`);
    }
    if (batch.report.status !== ATTEMPT_STATUS.COMPLETED) {
      throw new Error('分段体积报告尚未完成，批次暂不能签发');
    }

    const signing = buildSigning(batch, attempt, options);
    attempt.status = ATTEMPT_STATUS.ADOPTED;
    attempt.adoptedAt = signing.at;
    for (const other of batch.digest.attempts) {
      if (other.id !== attempt.id && other.status === ATTEMPT_STATUS.COMPLETED) {
        other.status = ATTEMPT_STATUS.NOT_ADOPTED;
        other.notAdoptedAt = signing.at;
        other.process.push({ id: uid('ev'), at: signing.at, type: 'not-adopted', message: '本批采用了另一笔同范围摘要，本笔保留为未采用' });
      }
    }
    batch.status = 'completed';
    batch.signingId = signing.id;
    batch.signing = signing;
    batch.adoptedAttemptId = attempt.id;
    batch.closedBy = signing.closedBy;
    if (options.handover) batch.handover = options.handover;
    addEvent(batch, 'batch-signed', `批次 ${batch.code} 办结：实际签发人 ${signing.signerActor}，采用 ${attempt.label}（${attempt.digestHash ?? '无哈希'}）；全批仅一笔有效签发 ${signing.code}`, {
      signingId: signing.id,
      signerActor: signing.signerActor,
      adoptedAttemptId: attempt.id,
    });
    state.signings.push(signing);
    return signing;
  }

  // 路径 A：接手人让原班的重提继续办结本批。
  function adoptAndComplete(batchId, attemptId, { actor } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    const attempt = findAttempt(batch, attemptId);
    if (!attempt) throw new Error('摘要笔次不存在');
    const signing = finalizeBatch(batch, attempt, { actor, closedBy: actor, mode: attempt.kind === 'initial' ? 'initial' : 'original-resubmit' });
    emit();
    return signing;
  }

  // 路径 B：从批次办理页明确移交给另一位值班人，采用其替补摘要办结。
  function handoverAndComplete(batchId, attemptId, { actor, targetActor } = {}) {
    const batch = getBatch(batchId);
    if (!batch) throw new Error('批次不存在');
    const attempt = findAttempt(batch, attemptId);
    if (!attempt) throw new Error('摘要笔次不存在');
    const handler = currentActor(actor);
    const handover = {
      id: uid('ho'),
      at: nowIso(),
      fromActor: handler,
      toActor: attempt.actor,
      targetActor: targetActor ?? attempt.actor,
      attemptId: attempt.id,
      message: `${handler} 从批次办理页明确交给 ${attempt.actor} 办结本批，采用 ${attempt.label}`,
    };
    addEvent(batch, 'batch-handover', handover.message, { handoverId: handover.id, fromActor: handler, toActor: attempt.actor });
    const signing = finalizeBatch(batch, attempt, { actor: handler, closedBy: handler, mode: 'handover-relief', handover });
    emit();
    return signing;
  }

  // ---- 分类查询：待办 / 撤回 / 有效签发 各自独立 ----

  function listTodos() {
    const todos = [];
    for (const batch of state.batches) {
      if (batch.status === 'completed') continue;
      const code = batch.code;
      if (batch.report.status !== ATTEMPT_STATUS.COMPLETED) {
        todos.push({
          id: `todo-${batch.id}-report`,
          kind: 'report',
          batchId: batch.id,
          batchCode: code,
          text: `【${code}】分段体积报告：${batch.report.status === ATTEMPT_STATUS.RUNNING ? '正在读取两段登记资料、整理八条报告' : '已受理，待完成'}`,
          done: false,
        });
      }
      const active = batch.digest.attempts.filter(a => [ATTEMPT_STATUS.ACCEPTED, ATTEMPT_STATUS.RUNNING].includes(a.status));
      const candidates = batch.digest.attempts.filter(a => a.status === ATTEMPT_STATUS.COMPLETED);
      const withdrawnCount = batch.digest.attempts.filter(a => a.status === ATTEMPT_STATUS.WITHDRAWN).length;
      if (active.length > 0) {
        todos.push({
          id: `todo-${batch.id}-digest-running`,
          kind: 'digest-running',
          batchId: batch.id,
          batchCode: code,
          text: `【${code}】校验制品摘要：${active.map(a => `${a.label}（${a.actor}）`).join('、')} 正在等待同一份第二段实际响应/计算`,
          done: false,
        });
      }
      if (candidates.length > 0) {
        todos.push({
          id: `todo-${batch.id}-adopt`,
          kind: 'adopt',
          batchId: batch.id,
          batchCode: code,
          text: `【${code}】已有 ${candidates.length} 笔同范围摘要实际完成（${candidates.map(a => `${a.label}·${a.actor}`).join('、')}），待接手人采用一笔并办结；已撤回 ${withdrawnCount} 笔`,
          done: false,
        });
      }
      if (active.length === 0 && candidates.length === 0 && batch.report.status === ATTEMPT_STATUS.COMPLETED) {
        todos.push({ id: `todo-${batch.id}-needs-submit`, kind: 'digest-missing', batchId: batch.id, batchCode: code, text: `【${code}】报告已完成，但没有可采用的摘要，需要重新提交`, done: false });
      }
    }
    return todos;
  }

  function listWithdrawals() {
    return [...state.withdrawals].sort((a, b) => (a.at < b.at ? 1 : -1));
  }

  function listSignings() {
    return [...state.signings].sort((a, b) => (a.at < b.at ? 1 : -1));
  }

  function reset() {
    state = freshState();
    persist();
    emit();
  }

  return {
    BATCH_KEY,
    subscribe,
    reload,
    getState,
    getBatch,
    createBatch,
    markReportRunning,
    completeReport,
    failReport,
    markAttemptRunning,
    completeAttempt,
    failAttempt,
    withdrawAttempt,
    claimDigestTask,
    resubmitDigest,
    submitReplacement,
    adoptAndComplete,
    handoverAndComplete,
    listTodos,
    listWithdrawals,
    listSignings,
    reset,
  };
}

export function attemptLabelOf(attempt) {
  return attempt?.label ?? `摘要第 ${(attempt?.seq ?? 0) + 1} 笔`;
}
