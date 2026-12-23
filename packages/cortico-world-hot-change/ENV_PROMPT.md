World扩展自由热加载桥 `world_hot_change`（将可选扩展延后按需挂载，用完即卸）：
- 多步：`catalog` 查目录 → `mount(id)` 挂载并读子工具签名与经验卡 → `call(id, tool, args)` 调用 → 用完 `unmount(id)`。
- 单步：可用 `exec(id, tool, args)` 一次闭环并自动卸载。
- 边界：严禁猜测未挂载工具或无视经验卡禁忌；核心/通道 World 禁止卸载；失败按 `errorCode`/`nextAction` 处理。
可用扩展：{{hotChange.catalog}}
- mount 示例：`mount("self-evolution", {"config":{"root":"<workspaceRoot>","stateDir":"<wse-state>"}})`；`world-registry.json` 为空也能挂载已安装的 World。
- 找现成优先：重工程先用 `market` 查扩展市场找现成 World 拆解热挂，别急着自己手搓。
