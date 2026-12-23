// Fixed Core reads only. No Hub, package manager or arbitrary URL input.
const sources = [
  ['/api/worlds', 'worlds', '运行环境'],
  ['/api/extensions', 'extensions', '已安装'],
  ['/api/extensions/search?kind=world', 'hits', '市场'],
];
const short = (v, size = 80) => typeof v === 'string' ? v.trim().slice(0, size) : '';

function project(row, field) {
  const world = field === 'worlds';
  const id = short(world ? row?.id : row?.name, 128);
  if (!id || (!world && (row.state === 'removed' || (row.kind && row.kind !== 'world')))) return null;
  if (field === 'extensions' && row.kind !== 'world') return null;
  const caps = [];
  for (const [key, title] of [['tools', '工具'], ['events', '事件'], ['capabilities', '能力']]) {
    if (!Array.isArray(row[key])) continue;
    const names = row[key].slice(0, 20).map(v => short(v?.name ?? v?.id ?? v)).filter(Boolean);
    if (names.length) caps.push(title + ' · ' + names.join('、'));
  }
  return {
    id, label: short(row.label ?? row.title) || id,
    version: short(row.installedVersion ?? row.version, 40),
    status: short(row.status ?? row.state, 32), worldId: short(row.worldId),
    description: short(row.description ?? row.metadata?.description, 240), caps,
  };
}

export async function readMarket(get) {
  return Promise.all(sources.map(async ([path, field, title]) => {
    try {
      const data = await get(path, AbortSignal.timeout(6000));
      const rows = data?.[field];
      if (!Array.isArray(rows)) throw new Error();
      const items = rows.slice(0, 150).map(row => project(row, field)).filter(Boolean);
      return { title, items, partial: data.partial === true || rows.length > 150 };
    } catch (error) {
      const note = [401, 403].includes(error?.status) ? '无读取权限，请检查配对'
        : error?.name === 'TimeoutError' ? '请求超时，请重试' : '暂不可用，请在电脑端查看';
      return { title, items: [], note };
    }
  }));
}
