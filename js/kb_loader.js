/**
 * 知识库按需分桶加载器与内存缓存
 * 首屏仅加载轻量级 kb/index.json；点击章节或打开右侧溯源抽屉时按需 fetch 对应分桶并缓存。
 */

let indexCache = null;
const bucketCache = new Map(); // bucketPath -> bucket JSON
const nodeCache = new Map();   // nodeId -> full node JSON

export async function loadIndex() {
  if (indexCache) return indexCache;
  const res = await fetch("./kb/index.json", { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`无法加载 kb/index.json (${res.status})，请确认已通过本地 HTTP 服务启动并运行 build_kb_index.py`);
  }
  indexCache = await res.json();
  return indexCache;
}

export function getIndexSync() {
  return indexCache;
}

export async function loadBucket(bucketPath) {
  if (bucketCache.has(bucketPath)) {
    return bucketCache.get(bucketPath);
  }
  const ver = indexCache?.generated_at ? `?v=${encodeURIComponent(indexCache.generated_at)}` : "";
  const res = await fetch(`./${bucketPath}${ver}`, { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`分桶加载失败: ${bucketPath} (${res.status})`);
  }
  const data = await res.json();
  bucketCache.set(bucketPath, data);
  for (const node of data.nodes || []) {
    nodeCache.set(node.id, node);
  }
  return data;
}

export async function loadNodeById(nodeId) {
  if (nodeCache.has(nodeId)) {
    return nodeCache.get(nodeId);
  }
  const idx = await loadIndex();
  const meta = idx.nodes[nodeId];
  if (!meta) return null;
  await loadBucket(meta.bucket);
  return nodeCache.get(nodeId) || null;
}

export function getNodeMeta(nodeId) {
  if (!indexCache) return null;
  return indexCache.nodes[nodeId] || indexCache.planned[nodeId] || null;
}

export async function loadAllActiveBuckets() {
  const idx = await loadIndex();
  const paths = Object.keys(idx.buckets || {});
  const results = await Promise.all(paths.map((p) => loadBucket(p)));
  return results;
}
