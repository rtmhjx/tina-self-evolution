import SwiftUI
import UserNotifications

@MainActor final class WorldAlerts: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = WorldAlerts()
    @Published private(set) var revision = 0
    private let defaults = UserDefaults.standard
    private func key(_ source: String, _ field: String) -> String {
        let canonicalSource = source == "milkcoo_app" ? "coo_mobile" : source
        return "coo.worldalert." + Data(canonicalSource.utf8).base64EncodedString() + "." + field
    }
    func enabled(_ source: String, _ field: String) -> Bool {
        let k = key(source, field)
        if defaults.object(forKey: k) != nil { return defaults.bool(forKey: k) }
        return field != "ordinary" && field != "banner"
    }
    func set(_ source: String, _ field: String, _ value: Bool) {
        defaults.set(value, forKey: key(source, field)); revision += 1
    }
    func configure() { UNUserNotificationCenter.current().delegate = self }
    func requestPermission() async throws -> Bool {
        do {
            let allowed = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            DiagnosticLog.shared.record(.notification, [.category: .label(.permission), .result: .label(allowed ? .succeeded : .denied)])
            return allowed
        } catch {
            DiagnosticLog.shared.record(.notification, [.category: .label(.permission), .result: .label(.failed), .code: .number((error as NSError).code)])
            throw error
        }
    }
    func recent(_ timestamp: String) -> Bool {
        let normal = ISO8601DateFormatter(), fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = fractional.date(from: timestamp) ?? normal.date(from: timestamp) else { return false }
        return abs(date.timeIntervalSinceNow) <= 60
    }
    func hint(_ event: RecordedEvent) -> String? {
        guard let data = event.original.data(using: .utf8), let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let meta = obj["meta"] as? [String: Any] ?? [:], kind = (meta["kind"] as? String ?? "").lowercased()
        if event.source == "desktop-pet", kind == "say", let beats = meta["beats"] as? [[String: Any]] {
            let text = beats.compactMap { $0["text"] as? String }.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }
        if event.source == "desktop-pet", kind == "ask", let question = meta["question"] as? String, !question.isEmpty {
            return "桌宠提问：\(question)（请在原窗口回答）"
        }
        let names: Set<String> = ["notice", "notification", "notify", "alert", "alarm", "reminder", "remind", "prompt", "tip", "warning", "warn"]
        let parts = event.type.lowercased().components(separatedBy: CharacterSet(charactersIn: "._:/-"))
        let notice = meta["notification"]
        let explicit = notice as? Bool == true || notice is [String: Any] || ((notice as? String)?.isEmpty == false)
        guard explicit || names.contains(kind) || parts.contains(where: names.contains) ||
              (enabled(event.source, "ordinary") && event.source != "coo_mobile" && event.source != "milkcoo_app") else { return nil }
        let text = (notice as? [String: Any])?["text"] as? String ?? notice as? String ?? event.text
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    func show(_ event: RecordedEvent, serverID: String) {
        guard enabled(event.source, "enabled"), enabled(event.source, "notification"), recent(event.timestamp), let text = hint(event) else { return }
        let content = UNMutableNotificationContent(); content.title = event.source; content.body = String(text.prefix(1000))
        content.sound = .default
        content.interruptionLevel = enabled(event.source, "banner") ? .active : .passive
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "coo-\(serverID)-\(event.id)", content: content, trigger: nil))
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                             withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler(notification.request.content.interruptionLevel == .passive ? [.list, .sound] : [.banner, .list, .sound])
    }
}

struct WorldAlertsView: View {
    @EnvironmentObject private var store: CooStore
    @ObservedObject private var settings = WorldAlerts.shared
    @State private var message = "前台同步时可显示提醒；后台实时推送尚未接入。"
    private var sources: [String] { Array(Set(store.events.map(\.source) + store.worlds.map(\.id))).filter { !$0.isEmpty }.sorted() }
    private func binding(_ source: String, _ field: String) -> Binding<Bool> {
        Binding(get: { settings.enabled(source, field) }, set: { settings.set(source, field, $0) })
    }
    var body: some View {
        Form {
            Section {
                Button("允许系统通知") { Task { do { message = try await settings.requestPermission() ? "系统已允许通知" : "系统未允许通知" } catch { message = error.localizedDescription } } }
                Text(message).font(.caption).foregroundStyle(.secondary)
                Text("通知栏、横幅和锁屏的最终显示由 iOS 系统设置决定。历史事件只保存，不重新提醒。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if sources.isEmpty { Text("同步事件后，这里会列出对应来源。 ").foregroundStyle(.secondary) }
            ForEach(sources, id: \.self) { source in
                Section(source) {
                    Toggle("允许该来源提醒", isOn: binding(source, "enabled"))
                    Toggle("小人气泡", isOn: binding(source, "bubble"))
                    Toggle("系统通知", isOn: binding(source, "notification"))
                    Toggle("普通事件也提醒", isOn: binding(source, "ordinary"))
                    Toggle("按重要通知展示", isOn: binding(source, "banner"))
                }
            }
        }.navigationTitle("World 提醒").navigationBarTitleDisplayMode(.inline)
            .task { _ = try? await store.loadWorlds() }
    }
}
