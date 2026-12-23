import SwiftUI

struct ModelControlView: View {
    @EnvironmentObject private var store: CooStore
    @State private var state: ModelState?
    @State private var provider = ""
    @State private var model = ""
    @State private var effort = "default"
    @State private var busy = false
    @State private var message = ""
    var body: some View {
        Form {
            Section {
                Text("这里修改的是已连接主机的 Coo 模型，可能影响使用同一连接的其他窗口。")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("读取当前配置") { Task { await refresh() } }.disabled(busy)
            }
            if let current = state {
                Section("模型连接") {
                    Picker("连接", selection: $provider) {
                        ForEach(current.providers) { item in Text(item.id + (item.ready ? "" : "（未配置）")).tag(item.id) }
                    }.disabled(busy).onChange(of: provider) { value in
                        if value != current.selected_provider { Task { await refresh(value) } }
                    }
                    if !current.models.isEmpty {
                        Picker("模型", selection: $model) {
                            if !current.models.contains(where: { $0.id == model }) { Text(model).tag(model) }
                            ForEach(current.models) { option in Text(option.name).tag(option.id) }
                        }
                    }
                    TextField("模型名称", text: $model).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Picker("思考强度", selection: $effort) {
                        ForEach(current.efforts, id: \.self) { Text($0).tag($0) }
                    }
                    Text(current.multimodal ? "当前模型配置声明支持图片" : "当前模型配置未声明支持图片")
                        .font(.caption).foregroundStyle(.secondary)
                    if let error = current.model_error { Text(error).font(.caption).foregroundStyle(.orange) }
                    Button("应用到 Coo") { Task { await apply() } }
                        .disabled(busy || provider.isEmpty || model.isEmpty || !current.providers.contains(where: { $0.id == provider && $0.ready }))
                }
            }
            if !message.isEmpty { Section { Text(message).font(.caption).foregroundStyle(.secondary) } }
        }.navigationTitle("模型与思考").navigationBarTitleDisplayMode(.inline)
            .task { await refresh() }
    }
    private func refresh(_ selection: String? = nil) async {
        guard !busy else { return }; busy = true; defer { busy = false }
        do { install(try await store.modelState(provider: selection)); message = "配置已读取" }
        catch { message = error.localizedDescription }
    }
    private func apply() async {
        guard !busy, let revision = state?.revision else { return }; busy = true; defer { busy = false }
        do { install(try await store.setModel(provider: provider, model: model, effort: effort, revision: revision)); message = "已应用并重新读取 Coo 配置" }
        catch { message = error.localizedDescription }
    }
    private func install(_ value: ModelState) { state = value; provider = value.selected_provider; model = value.model; effort = value.effort }
}
