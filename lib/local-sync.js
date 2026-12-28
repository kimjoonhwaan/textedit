// Drive 트리의 변경(이름 변경/이동/삭제)을 로컬 미러에 반영한다.
// 원칙: Drive에서 온 파일만 지우고, 로컬 전용 파일은 지우거나 덮어쓰지 않는다.
import fs from "fs/promises";
import path from "path";

const TEMP_SUFFIX = ".__moving";

const exists = async (target) => {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
};

const depth = (p) => (p || "").split("/").length;

// from 폴더를 to 로 옮긴다. to 가 이미 있으면 덮어쓰지 않고 합친다.
async function mergeDir(from, to) {
  if (from.toLowerCase() === to.toLowerCase() || !(await exists(to))) {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);
    return;
  }
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await mergeDir(source, target);
    } else if (!(await exists(target))) {
      await fs.rename(source, target);
    }
  }
  await fs.rmdir(from).catch((err) => {
    if (err.code !== "ENOTEMPTY") throw err;
  });
}

async function moveDir(from, to) {
  if (!(await exists(from))) return false;
  // 자기 하위로 옮기는 경우에는 임시 이름을 거친다.
  if (to.startsWith(from + path.sep)) {
    const temp = from + TEMP_SUFFIX;
    await fs.rename(from, temp);
    await mergeDir(temp, to);
  } else {
    await mergeDir(from, to);
  }
  return true;
}

// 비어 있는 폴더만 아래에서부터 삭제한다.
async function removeEmptyDirs(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
  let empty = true;
  for (const entry of entries) {
    if (entry.isDirectory() && (await removeEmptyDirs(path.join(dir, entry.name)))) continue;
    empty = false;
  }
  if (empty) await fs.rmdir(dir);
  return empty;
}

export async function applyDriveChanges({ prev, tree, resolveNote, resolveFolder }) {
  const stats = { renamedFolders: 0, renamedFiles: 0, deletedFolders: 0, deletedFiles: 0 };

  // 앱 폴더 자체가 바뀌었으면 이전 스냅샷과 비교할 수 없다.
  if (prev.rootId && tree.rootId && prev.rootId !== tree.rootId) return stats;
  // rootId 가 없는 예전 스냅샷은 겹치는 항목이 하나도 없으면 다른 폴더로 본다.
  if (!prev.rootId && tree.rootId) {
    const prevIds = [...Object.keys(prev.folders || {}), ...Object.keys(prev.files || {})];
    const currentIds = new Set([...(tree.folders || []), ...(tree.files || [])].map((f) => f.id));
    if (prevIds.length && !prevIds.some((id) => currentIds.has(id))) return stats;
  }

  const currentFolders = new Map((tree.folders || []).map((f) => [f.id, f.path]));
  const currentFiles = new Map((tree.files || []).map((f) => [f.id, f.path]));
  const currentFolderPaths = new Set(currentFolders.values());
  const currentFilePaths = new Set(currentFiles.values());

  // 이미 옮긴 상위 폴더를 반영해 이전 경로를 다시 계산한다.
  const moves = [];
  const remap = (p) =>
    moves.reduce(
      (acc, [from, to]) =>
        acc === from || acc.startsWith(`${from}/`) ? to + acc.slice(from.length) : acc,
      p
    );

  // 1) 폴더 이름 변경/이동: 상위 폴더부터
  const prevFolders = Object.entries(prev.folders || {}).sort(
    (a, b) => depth(a[1].path) - depth(b[1].path)
  );
  for (const [id, info] of prevFolders) {
    const target = currentFolders.get(id);
    if (!target) continue;
    const source = remap(info.path);
    if (source === target) continue;
    const from = resolveFolder(source);
    const to = resolveFolder(target);
    if (!from || !to) continue;
    try {
      if (await moveDir(from.dirPath, to.dirPath)) {
        moves.push([source, target]);
        stats.renamedFolders++;
      }
    } catch (err) {
      console.warn("[reconcile] 로컬 폴더 이동 실패:", err.message);
    }
  }

  // 2) Drive에서 삭제된 파일
  const renames = [];
  for (const [id, info] of Object.entries(prev.files || {})) {
    const source = remap(info.path);
    const target = currentFiles.get(id);
    if (target) {
      if (target !== source) renames.push([source, target]);
      continue;
    }
    // 같은 경로에 다른 Drive 파일이 새로 생겼으면 남겨 둔다.
    if (currentFilePaths.has(source)) continue;
    const resolved = resolveNote(source);
    if (!resolved) continue;
    try {
      await fs.unlink(resolved.filePath);
      stats.deletedFiles++;
    } catch (err) {
      if (err.code !== "ENOENT") console.warn("[reconcile] 로컬 삭제 실패:", err.message);
    }
  }

  // 3) 파일 이름 변경/이동: 서로 이름을 맞바꾼 경우를 위해 임시 이름을 거친다.
  const staged = [];
  for (const [source, target] of renames) {
    const from = resolveNote(source);
    const to = resolveNote(target);
    if (!from || !to || !(await exists(from.filePath))) continue;
    const temp = from.filePath + TEMP_SUFFIX;
    try {
      await fs.rename(from.filePath, temp);
      staged.push({ temp, from: from.filePath, to: to.filePath });
    } catch (err) {
      console.warn("[reconcile] 로컬 노트 이동 실패:", err.message);
    }
  }
  for (const { temp, from, to } of staged) {
    try {
      const caseOnly = from.toLowerCase() === to.toLowerCase();
      if (!caseOnly && (await exists(to))) {
        console.warn("[reconcile] 대상이 이미 있어 옮기지 않음:", to);
        await fs.rename(temp, from);
        continue;
      }
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(temp, to);
      stats.renamedFiles++;
    } catch (err) {
      console.warn("[reconcile] 로컬 노트 이동 실패:", err.message);
      await fs.rename(temp, from).catch((e) =>
        console.error("[reconcile] 임시 파일 복구 실패:", temp, e.message)
      );
    }
  }

  // 4) Drive에서 삭제된 폴더: 비어 있을 때만 삭제
  const deletedFolders = prevFolders
    .filter(([id]) => !currentFolders.has(id))
    .sort((a, b) => depth(b[1].path) - depth(a[1].path));
  for (const [, info] of deletedFolders) {
    const source = remap(info.path);
    if (currentFolderPaths.has(source)) continue;
    const resolved = resolveFolder(source);
    if (!resolved) continue;
    try {
      if (await removeEmptyDirs(resolved.dirPath)) stats.deletedFolders++;
    } catch (err) {
      console.warn("[reconcile] 폴더 삭제 실패:", err.message);
    }
  }

  return stats;
}
