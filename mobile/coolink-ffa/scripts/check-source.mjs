import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { files } = JSON.parse(readFileSync(join(root, 'sources.json'), 'utf8'));
if (!files || Object.keys(files).length === 0) throw new Error('来源清单为空');
for (const [name, entry] of Object.entries(files)) {
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('来源清单含无效相对路径');
  }
  const path = join(root, name);
  if (!lstatSync(path).isFile()) throw new Error('需要普通文件 ' + name);
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== entry.sha256) {
    throw new Error('文件校验失败 ' + name);
  }
}
console.log(`已核对 CooLink 源码清单中的 ${Object.keys(files).length} 个文件。`);
