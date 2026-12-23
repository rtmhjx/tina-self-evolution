import SwiftUI

struct WorldCatalogView: View {
    @EnvironmentObject private var store: CooStore
    @State private var market: WorldMarket?
    @State private var tab = 0
    @State private var loading = false
    @State private var search = ""
    @State private var message = ""
    private var worlds: [CooWorld] {
        store.worlds.filter { search.isEmpty || ($0.label + " " + $0.id).localizedCaseInsensitiveContains(search) }
    }
    private var hits: [MarketEntry] {
        (market?.hits ?? []).filter { search.isEmpty || ($0.label + " " + $0.name + " " + $0.description).localizedCaseInsensitiveContains(search) }
    }
    var body: some View {
        List {
            Section {
                Picker("范围", selection: $tab) { Text("我的 World").tag(0); Text("扩展市场").tag(1) }.pickerStyle(.segmented)
                TextField("搜索 World", text: $search)
                Button(loading ? "读取中…" : "刷新") { Task { await refresh() } }.disabled(loading)
                if !message.isEmpty { Text(message).font(.caption).foregroundStyle(.secondary) }
            }
            if tab == 0 {
                ForEach(worlds) { world in
                    NavigationLink {
                        Form {
                            Section(world.label) {
                                LabeledContent("标识", value: world.id)
                                LabeledContent("状态", value: status(world))
                                if let version = world.version { LabeledContent("版本", value: version) }
                                if let package = world.package { LabeledContent("扩展包", value: package) }
                            }
                            Section { NavigationLink("手机提醒设置") { WorldAlertsView() } }
                            Section { Text("目前手机端只能查看和设置提醒；安装、启停仍在主机 Coo 完成。") }
                        }.navigationTitle(world.label).navigationBarTitleDisplayMode(.inline)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) { Text(world.label); Text(status(world)).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            } else {
                ForEach(hits) { item in
                    NavigationLink {
                        Form {
                            Section(item.label) {
                                Text(item.description)
                                LabeledContent("包", value: item.name); LabeledContent("版本", value: item.version)
                                LabeledContent("作者", value: item.author); LabeledContent("许可", value: item.license)
                                LabeledContent("状态", value: item.installed ? "已安装" : "未安装")
                            }
                            if let url = packageURL(item.name) { Section { Link("查看扩展包页面", destination: url) } }
                            Section { Text("此版本还不能在手机上安装 World。") }
                        }.navigationTitle(item.label).navigationBarTitleDisplayMode(.inline)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) { Text(item.label); Text(item.description).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                    }
                }
            }
        }.navigationTitle("World 扩展").navigationBarTitleDisplayMode(.inline)
            .task(id: tab) { await refresh() }
    }
    private func status(_ value: CooWorld) -> String {
        if value.package_state == "pending-restart" { return "已安装 · 待重启" }
        if value.package_state == "removed" { return "已卸载 · 待重启" }
        switch value.status { case "active": return "运行中"; case "inactive": return "已关闭"; case "missing": return "加载失败"; default: return "尚未加载" }
    }
    private func packageURL(_ name: String) -> URL? {
        var allowed = CharacterSet.urlPathAllowed; allowed.remove(charactersIn: "?#")
        guard let value = name.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: "https://www.npmjs.com/package/" + value)
    }
    private func refresh() async {
        guard !loading else { return }; loading = true; defer { loading = false }
        do {
            if tab == 0 { try await store.loadWorlds(); message = "点击条目可查看详情。" }
            else { let result = try await store.market(); market = result; message = result.partial ? "市场仅返回了部分结果。" : "点击条目可查看详情。" }
        } catch { message = error.localizedDescription }
    }
}
