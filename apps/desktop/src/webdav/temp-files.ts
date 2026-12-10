// Boot-time cleanup of orphaned *.part upload temp files.
import fs = require('node:fs');
import path = require('node:path');

export function removeOrphanPart(tmpDir: string, inUse: Set<string>, name: string): number {
  if (!name.endsWith('.part')) return 0;
  const fullPath = path.join(tmpDir, name);
  if (inUse.has(fullPath)) return 0;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fullPath);
  } catch {
    return 0;
  }
  if (!st.isFile() || st.isSymbolicLink()) return 0;
  try {
    fs.rmSync(fullPath, { force: true });
  } catch {
    return -1;
  }
  return st.size;
}

export function cleanupTempFiles(tmpDir: string, inUse: Set<string>, log: (...args: unknown[]) => void): { arquivos: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  let failures = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(tmpDir);
  } catch {
    return { arquivos: files, bytes };
  }
  for (const name of entries) {
    const freed = removeOrphanPart(tmpDir, inUse, name);
    if (freed < 0) {
      failures++;
      continue;
    }
    if (!freed && !name.endsWith('.part')) continue;
    if (freed > 0) {
      files++;
      bytes += freed;
    }
  }
  if (failures) log(`Não consegui remover ${failures} temporário(s) órfão(s) na limpeza de boot; o próximo boot tenta de novo.`);
  if (files) log(`Limpeza de temporários: ${files} *.part órfão(s) removido(s), ${bytes} byte(s) liberado(s).`);
  return { arquivos: files, bytes };
}