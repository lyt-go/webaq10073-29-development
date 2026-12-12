// 批次试测运行器：
// - 两段登记资料（register-first / register-second）在同一标签内按 URL 去重，
//   多个摘要笔次（旧摘要、原班重提、另一值班人替补）并发等待同一份实际响应；
// - 动态 import 使用与 recipes.js 完全相同的字面量说明符，Vite 会改写成同一模块 URL，
//   浏览器模块映射本身也会合并并发加载，因此每段最多产生一次真实网络请求；
// - 真实请求从 Resource Timing 取数，随批次回执留痕。

const SEGMENT_FILES = {
  first: 'register-first.json',
  second: 'register-second.json',
};

// segment -> 进行中/已完成的模块数据 Promise（跨笔次共享）
const inflight = new Map();
// segment -> 本标签内该段最近一次真实资源请求记录
const requestRecords = new Map();
const phaseListeners = new Set();

export function onSegmentPhase(listener) {
  phaseListeners.add(listener);
  return () => phaseListeners.delete(listener);
}

function emitPhase(phase) {
  for (const listener of phaseListeners) {
    try {
      listener(phase);
    } catch {
      // 订阅者异常不影响加载
    }
  }
}

// 必须保留字面量说明符，Vite/Rollup 才能静态改写并代码分割。
function importSegment(segment) {
  if (segment === 'first') return import('./register-first.json');
  return import('./register-second.json');
}

function pathnameOf(url) {
  try {
    return new URL(url, globalThis.location?.href ?? 'http://localhost/').pathname;
  } catch {
    return String(url);
  }
}

function snapshotEntry(file, segment, initiatedAt) {
  if (typeof performance === 'undefined' || !performance.getEntriesByType) return null;
  const entries = performance.getEntriesByType('resource')
    .filter(entry => pathnameOf(entry.name).includes(`register-${segment}`));
  // 优先取本次发起之后的那条；若模块已由模块映射缓存，则取本标签内该段唯一一条真实请求。
  let entry = [...entries].reverse().find(e => e.startTime >= initiatedAt - 5) ?? entries.at(-1) ?? null;
  if (!entry) return null;
  const url = new URL(entry.name, globalThis.location?.href ?? 'http://localhost/');
  return {
    segmentFile: file,
    path: url.pathname,
    query: url.search || '',
    url: entry.name,
    initiatorType: entry.initiatorType ?? null,
    start: Math.round(entry.startTime),
    finish: Math.round(entry.responseEnd ?? entry.startTime + entry.duration),
    duration: Math.round(entry.duration),
    transferBytes: entry.transferSize ?? 0,
    encodedBytes: entry.encodedBodySize ?? 0,
    decodedBytes: entry.decodedBodySize ?? 0,
    observedCount: entries.length,
    reusedModuleCache: entry.startTime < initiatedAt - 5,
  };
}

export function loadSegment(segment) {
  const file = SEGMENT_FILES[segment];
  if (!file) return Promise.reject(new Error(`未知登记段：${segment}`));
  if (!inflight.has(segment)) {
    const initiatedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    emitPhase({ segment, file, phase: 'request-start', at: initiatedAt });
    const task = importSegment(segment)
      .then(mod => {
        const record = snapshotEntry(file, segment, initiatedAt);
        if (record) requestRecords.set(segment, record);
        emitPhase({ segment, file, phase: 'response-end', at: performance.now(), record });
        return mod.default;
      })
      .catch(error => {
        inflight.delete(segment);
        emitPhase({ segment, file, phase: 'error', error: String(error?.message ?? error) });
        throw error;
      });
    inflight.set(segment, task);
  }
  return inflight.get(segment);
}

export async function loadRegistrationSegments() {
  const [first, second] = await Promise.all([loadSegment('first'), loadSegment('second')]);
  return { first, second };
}

function segmentRows(segment) {
  return segment.map(({ name, bytes }) => `${name} · ${bytes} B`);
}

export function getSegmentRequestRecords() {
  return {
    first: requestRecords.get('first') ?? null,
    second: requestRecords.get('second') ?? null,
  };
}

// 第 1 项：分段体积报告（完整模式 = 两段共八条），固化行与当时的真实读数。
export async function runReport() {
  const perfStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { first, second } = await loadRegistrationSegments();
  const rows = [...segmentRows(first), ...segmentRows(second)];
  const all = [...first, ...second];
  const rowBytesTotal = all.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
  const records = getSegmentRequestRecords();
  const requests = [records.first, records.second].filter(Boolean).map(record => ({
    ...record,
    start: record.start - Math.round(perfStart),
    finish: record.finish - Math.round(perfStart),
  }));
  const networkTransferBytes = requests.reduce((sum, record) => sum + (record.transferBytes || 0), 0);
  return {
    rows,
    segmentRequests: [records.first, records.second].filter(Boolean),
    secondRequest: records.second ?? null,
    readings: {
      rowsCount: rows.length,
      rowBytesTotal,
      networkTransferBytes,
      perfStart,
      requests,
    },
  };
}

// 第 2 项：完整校验制品摘要（完整范围 = 两段八条记录的 SHA-256）。
// 多笔并发调用时共享 loadSegment 的同一个 Promise，只等同一份第二段响应。
export async function runDigestScope() {
  const { checksumRows: computeRows } = await import('./checksum.js');
  const { first, second } = await loadRegistrationSegments();
  const scopeRows = [...first, ...second];
  const rows = await computeRows(scopeRows);
  const inputBytes = new TextEncoder().encode(JSON.stringify(scopeRows)).byteLength;
  const records = getSegmentRequestRecords();
  return {
    rows,
    hash: rows[1] ?? null,
    recordCount: scopeRows.length,
    inputBytes,
    scope: 'detail-8',
    segmentRequests: [records.first, records.second].filter(Boolean),
    secondRequest: records.second ?? null,
  };
}
