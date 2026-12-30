import Foundation
import CryptoKit
import SwiftUI

@MainActor final class CooStore: ObservableObject {
    @Published var endpoint: String
    @Published var draft = ""
    @Published var preparedPhoto: Data?
    @Published var preparedFile: PreparedFile?
    @Published var entries: [ChatEntry] = []
    @Published var events: [RecordedEvent] = []
    @Published var eventWarning: String?
    @Published private(set) var filesSupported = false
    @Published var worlds: [CooWorld] = []
    @Published private(set) var connectionRevision = 0
    @Published var connectionText = "尚未连接"
    @Published var errorText: String?
    @Published var working = false
    private var token: String?
    private var history: LocalHistory?
    private var verifiedEventRevision: Int?
    @Published private(set) var synchronizing = false
    private let deviceID: String
    var canSend: Bool { token != nil && history != nil && !synchronizing && !working }

    init() {
        let defaults = UserDefaults.standard
        endpoint = defaults.string(forKey: "coo.endpoint") ?? ""
        if let existing = defaults.string(forKey: "coo.deviceID") { deviceID = existing }
        else { let fresh = "ios-" + UUID().uuidString.lowercased(); defaults.set(fresh, forKey: "coo.deviceID"); deviceID = fresh }
        if !endpoint.isEmpty {
            token = Keychain.read(account: endpoint)
            do { history = try load(endpoint); entries = history?.entries ?? []; events = history?.events ?? []; filesSupported = history?.supportsFiles == true; connectionText = token == nil ? "请重新连接" : "等待连接" }
            catch { errorText = "无法读取本机对话记录，已停止同步，请先检查设备存储。"; token = nil }
        }
    }

    private func historyURL(_ endpoint: String) throws -> URL {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let directory = base.appendingPathComponent("CooConnections", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let key = SHA256.hash(data: Data(endpoint.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(key + ".json")
    }
    private func load(_ endpoint: String) throws -> LocalHistory? {
        let url = try historyURL(endpoint)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(LocalHistory.self, from: Data(contentsOf: url))
    }
    private func save(_ value: LocalHistory, endpoint: String) throws {
        try JSONEncoder().encode(value).write(to: historyURL(endpoint), options: .atomic)
    }
    private func mediaURL(_ address: String, id: String) throws -> URL {
        let history = try historyURL(address)
        let dir = history.deletingPathExtension().appendingPathExtension("media")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let key = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
        return dir.appendingPathComponent(key + ".json")
    }
    private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    private func storeMedia(_ media: MediaPayload, address: String, id: String) throws {
        try JSONEncoder().encode(media).write(to: mediaURL(address, id: id), options: .atomic)
    }
    private func cachedMedia(_ address: String, id: String) throws -> MediaPayload? {
        let url = try mediaURL(address, id: id)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let media = try JSONDecoder().decode(MediaPayload.self, from: Data(contentsOf: url))
        guard media.data.count <= 8 * 1024 * 1024, !media.data.isEmpty, sha(media.data) == media.sha256 else { throw CooError.mediaInvalid }
        return media
    }
    private func request<T: Decodable>(_ address: String, path: String, method: String = "GET", body: Data? = nil, bearer: String? = nil, timeout: TimeInterval = 20) async throws -> T {
        let action = DiagnosticFormat.operation(path: path), started = Date()
        func elapsed() -> Int { Int(Date().timeIntervalSince(started) * 1000) }
        guard let url = URL(string: address + path) else {
            DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.failed), .category: .label(.local)])
            throw CooError.address
        }
        var req = URLRequest(url: url); req.httpMethod = method; req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let bearer = bearer { req.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization") }
        if method == "GET" && path.hasPrefix("/v1/feed?") {
            req.setValue("1", forHTTPHeaderField: "X-CooDock-Event-Head")
        }
        req.httpBody = body
        let result: (Data, URLResponse)
        do { result = try await URLSession.shared.data(for: req) }
        catch {
            let code = (error as NSError).code
            if code != NSURLErrorCancelled {
                DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.failed), .category: .label(.network), .code: .number(code), .duration: .number(elapsed())], throttle: true)
            }
            throw error
        }
        let (data, response) = result
        guard let http = response as? HTTPURLResponse else {
            DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.failed), .category: .label(.decode)], throttle: true)
            throw CooError.malformed
        }
        if !(200..<300).contains(http.statusCode) {
            DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.failed), .category: .label(.http), .status: .number(http.statusCode), .duration: .number(elapsed())], throttle: true)
        }
        if http.statusCode == 401 && path == "/v1/ios/pair" { throw CooError.pairing }
        guard (200..<300).contains(http.statusCode) else { throw CooError.server("HTTP \(http.statusCode)") }
        do {
            let value = try JSONDecoder().decode(T.self, from: data)
            if method != "GET" && action != .camera {
                DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.succeeded), .status: .number(http.statusCode), .duration: .number(elapsed())])
            }
            return value
        } catch {
            DiagnosticLog.shared.record(.request, [.action: .label(action), .result: .label(.failed), .category: .label(.decode), .status: .number(http.statusCode)], throttle: true)
            throw CooError.malformed
        }
    }

    func pair(address: String, code: String) async {
        guard !working && !synchronizing else { return }
        DiagnosticLog.shared.record(.connection, [.action: .label(.pair), .result: .label(.started)])
        working = true; defer { working = false }
        do {
            let candidate = try CooEndpoint.normalize(address)
            let body = try JSONSerialization.data(withJSONObject: ["code": code.trimmingCharacters(in: .whitespacesAndNewlines)])
            let pair: PairResponse = try await request(candidate, path: "/v1/ios/pair", method: "POST", body: body)
            guard pair.`protocol` == "tina-mobile/1" else { throw CooError.malformed }
            let health: Health = try await request(candidate, path: "/v1/health", bearer: pair.token)
            guard health.ok, health.`protocol` == "tina-mobile/1", health.server_id == pair.server_id else { throw CooError.serverChanged }
            let existing = try load(candidate)
            if let existing = existing, existing.serverID != pair.server_id { throw CooError.serverChanged }
            var loaded = existing ?? LocalHistory(serverID: pair.server_id)
            loaded.supportsFiles = health.files == true
            try save(loaded, endpoint: candidate)
            try Keychain.save(pair.token, account: candidate)
            endpoint = candidate; token = pair.token; history = loaded; entries = loaded.entries; events = loaded.events ?? []; filesSupported = loaded.supportsFiles == true
            worlds = []; connectionRevision += 1
            UserDefaults.standard.set(candidate, forKey: "coo.endpoint")
            connectionText = "已连接 Coo"; errorText = nil
            DiagnosticLog.shared.record(.connection, [.action: .label(.pair), .result: .label(.succeeded)])
        } catch {
            DiagnosticLog.shared.record(.connection, [.action: .label(.pair), .result: .label(.failed)])
            errorText = error.localizedDescription; connectionText = "连接未完成"
        }
    }

    func pair(url: URL) async {
        do { let (address, code) = try CooEndpoint.parsePairURL(url); await pair(address: address, code: code) }
        catch { DiagnosticLog.shared.record(.connection, [.action: .label(.pair), .result: .label(.failed), .category: .label(.local)]); errorText = error.localizedDescription }
    }
    func send() async {
        let text = draft
        guard canSend, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.utf16.count <= 32000, var next = history else { return }
        let item = PendingMessage(id: UUID().uuidString.lowercased(), device_id: deviceID,
                                  text: text, created_at: ISO8601DateFormatter().string(from: Date()))
        next.pending.append(item)
        next.entries.append(ChatEntry(id: item.id, kind: "user_message", text: text, createdAt: item.created_at, state: "pending", sourceRef: nil))
        do {
            try save(next, endpoint: endpoint); history = next; entries = next.entries; draft = ""; errorText = nil
            DiagnosticLog.shared.record(.queue, [.action: .label(.send), .category: .label(.message), .result: .label(.succeeded), .count: .number(next.pending.count)])
        }
        catch { DiagnosticLog.shared.record(.queue, [.action: .label(.send), .category: .label(.local), .result: .label(.failed)]); errorText = CooError.disk.localizedDescription; return }
        await sync()
    }

    @discardableResult func sendMedia(_ bytes: Data, mime: String, label: String, fileName: String? = nil) async -> Bool {
        guard canSend, var next = history else { DiagnosticLog.shared.record(.media, [.action: .label(.send), .result: .label(.failed), .category: .label(.local)]); errorText = CooError.busy.localizedDescription; return false }
        guard fileName == nil || filesSupported else { DiagnosticLog.shared.record(.media, [.action: .label(.send), .result: .label(.failed), .category: .label(.file)]); errorText = "主机手机通道需要升级后才能接收视频或文件。"; return false }
        guard !bytes.isEmpty, bytes.count <= 8 * 1024 * 1024 else { DiagnosticLog.shared.record(.media, [.action: .label(.send), .result: .label(.failed), .size: .number(bytes.count)]); errorText = CooError.mediaTooLarge.localizedDescription; return false }
        let input = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? label : draft
        guard input.utf16.count <= 32000 else { errorText = "文字内容过长。"; return false }
        let id = UUID().uuidString.lowercased(), digest = sha(bytes), now = ISO8601DateFormatter().string(from: Date())
        let item = PendingMessage(id: id, device_id: deviceID, text: input, created_at: now, mime: mime, sha256: digest, fileName: fileName)
        next.pending.append(item)
        next.entries.append(ChatEntry(id: id, kind: "user_message", text: input, createdAt: now, state: "pending", sourceRef: "coo-media:" + id))
        do {
            try storeMedia(MediaPayload(mime: mime, sha256: digest, data: bytes, fileName: fileName), address: endpoint, id: id)
            try save(next, endpoint: endpoint)
            history = next; entries = next.entries; draft = ""; errorText = nil
            DiagnosticLog.shared.record(.media, [.action: .label(.send), .category: .label(DiagnosticFormat.media(mime: mime, isFile: fileName != nil)), .result: .label(.succeeded), .size: .number(bytes.count), .count: .number(next.pending.count)])
        } catch { DiagnosticLog.shared.record(.media, [.action: .label(.send), .category: .label(.local), .result: .label(.failed)]); errorText = CooError.disk.localizedDescription; return false }
        await sync()
        return true
    }

    func loadMedia(id: String) async throws -> MediaPayload {
        let address = endpoint
        if let cached = try cachedMedia(address, id: id) { return cached }
        guard let token = token, !address.isEmpty,
              let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { throw CooError.mediaInvalid }
        let result: MediaResponse = try await request(address, path: "/v1/media?id=\(encoded)&device_id=\(deviceID)", bearer: token)
        guard result.id == id, result.device_id == deviceID, let data = Data(base64Encoded: result.data),
              !data.isEmpty, data.count <= 8 * 1024 * 1024, sha(data) == result.sha256 else { throw CooError.mediaInvalid }
        let media = MediaPayload(mime: result.mime, sha256: result.sha256, data: data, fileName: result.file_name)
        try storeMedia(media, address: address, id: id)
        DiagnosticLog.shared.record(.media, [.action: .label(.receive), .category: .label(DiagnosticFormat.media(mime: result.mime, isFile: result.file_name != nil)), .result: .label(.succeeded), .size: .number(data.count)])
        return media
    }

    func queuePetTouch(_ kind: String, from link: CameraLink) async {
        guard ["poke", "pet", "grab", "drop", "throw", "crash"].contains(kind) else { return }
        while synchronizing || working {
            do { try await Task.sleep(nanoseconds: 200_000_000) } catch { return }
        }
        guard endpoint == link.endpoint, token == link.token, var next = history else { return }
        let id = UUID().uuidString.lowercased()
        let item = PendingMessage(id: id, device_id: deviceID, text: "桌宠互动", created_at: ISO8601DateFormatter().string(from: Date()), touchKind: kind)
        next.pending.append(item)
        do { try save(next, endpoint: endpoint); history = next; DiagnosticLog.shared.record(.pet, [.action: .label(.touch), .result: .label(.succeeded), .count: .number(next.pending.count)]) }
        catch { DiagnosticLog.shared.record(.pet, [.action: .label(.touch), .result: .label(.failed), .category: .label(.local)]); errorText = CooError.disk.localizedDescription; return }
        await sync()
    }

    private func connectedToken() throws -> String { guard let value = token, !endpoint.isEmpty else { throw CooError.server("尚未连接 Coo") }; return value }
    func cameraLink() throws -> CameraLink { CameraLink(endpoint: endpoint, token: try connectedToken(), deviceID: deviceID) }
    func cameraStart(link: CameraLink, id: String, quality: String, interval: Int, adaptive: Bool, proactive: Bool) async throws -> CameraConfig {
        let data = try JSONSerialization.data(withJSONObject: ["device_id": link.deviceID, "session_id": id, "quality": quality,
            "interval_sec": interval, "adaptive": adaptive, "proactive": proactive])
        return try await request(link.endpoint, path: "/v1/camera/session", method: "POST", body: data, bearer: link.token)
    }
    func cameraControl(link: CameraLink, id: String, patch: [String: Any]? = nil) async throws -> CameraConfig {
        if let patch = patch {
            var value = patch; value["device_id"] = link.deviceID; value["session_id"] = id
            return try await request(link.endpoint, path: "/v1/camera/control", method: "POST",
                                     body: JSONSerialization.data(withJSONObject: value), bearer: link.token)
        }
        return try await request(link.endpoint, path: "/v1/camera/control?device_id=\(link.deviceID)&session_id=\(id)", bearer: link.token)
    }
    func cameraFrame(link: CameraLink, id: String, bytes: Data, capturedAt: String, changed: Bool) async throws -> CameraFrameResult {
        guard bytes.count <= 4 * 1024 * 1024 else { throw CooError.mediaTooLarge }
        let data = try JSONSerialization.data(withJSONObject: ["device_id": link.deviceID, "session_id": id,
            "captured_at": capturedAt, "mime": "image/jpeg",
            "changed": changed, "data": bytes.base64EncodedString()])
        return try await request(link.endpoint, path: "/v1/camera/frame", method: "POST", body: data, bearer: link.token)
    }
    func cameraStop(link: CameraLink, id: String) async throws {
        let _: BasicResult = try await request(link.endpoint, path: "/v1/camera/session?device_id=\(link.deviceID)&session_id=\(id)", method: "DELETE", bearer: link.token)
    }
    func modelState(provider: String? = nil) async throws -> ModelState {
        var allowed = CharacterSet.urlQueryAllowed; allowed.remove(charactersIn: "&=+#")
        let query = provider.flatMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }.map { "?provider=" + $0 } ?? ""
        return try await request(endpoint, path: "/v1/model" + query, bearer: connectedToken())
    }
    func setModel(provider: String, model: String, effort: String, revision: String) async throws -> ModelState {
        let body = try JSONSerialization.data(withJSONObject: ["provider": provider, "model": model, "effort": effort, "revision": revision])
        return try await request(endpoint, path: "/v1/model", method: "POST", body: body, bearer: connectedToken())
    }
    func loadWorlds() async throws {
        let address = endpoint, revision = connectionRevision
        let response: WorldLibrary = try await request(address, path: "/v1/world-library", bearer: connectedToken())
        guard address == endpoint, revision == connectionRevision else { return }
        worlds = response.worlds
    }
    func market() async throws -> WorldMarket { try await request(endpoint, path: "/v1/world-market", bearer: connectedToken(), timeout: 60) }

    func sync() async {
        guard !synchronizing, !working, let token = token, var current = history else { return }
        synchronizing = true; defer { synchronizing = false }
        let address = endpoint
        do {
            let health: Health = try await request(address, path: "/v1/health", bearer: token)
            guard health.ok, health.`protocol` == "tina-mobile/1", health.server_id == current.serverID else { throw CooError.serverChanged }
            let filesChanged = current.supportsFiles != (health.files == true)
            let idle = current.pending.isEmpty && !filesChanged
            if filesChanged {
                current.supportsFiles = health.files == true; try save(current, endpoint: address)
                history = current; filesSupported = health.files == true
            }
            while let item = current.pending.first {
                let path: String
                let body: Data
                if let touch = item.touchKind {
                    path = "/v1/pet/touch"
                    body = try JSONSerialization.data(withJSONObject: ["id": item.id, "device_id": item.device_id,
                        "kind": touch, "created_at": item.created_at])
                } else if let mime = item.mime, let digest = item.sha256 {
                    guard item.fileName == nil || health.files == true else { throw CooError.server("主机需要升级才能发送待发文件") }
                    guard let media = try cachedMedia(address, id: item.id), media.mime == mime, media.sha256 == digest else { throw CooError.mediaInvalid }
                    path = "/v1/media"
                    var payload: [String: Any] = ["id": item.id, "device_id": item.device_id,
                        "text": item.text, "created_at": item.created_at, "mime": mime, "sha256": digest, "data": media.data.base64EncodedString()]
                    if let name = item.fileName { payload["file_name"] = name }
                    body = try JSONSerialization.data(withJSONObject: payload)
                } else { path = "/v1/messages"; body = try JSONEncoder().encode(item) }
                let ack: Ack = try await request(address, path: path, method: "POST", body: body, bearer: token)
                guard ack.id == item.id else { throw CooError.malformed }
                current.pending.removeFirst()
                if let index = current.entries.firstIndex(where: { $0.id == item.id }) { current.entries[index].state = ack.state }
                try save(current, endpoint: address); history = current; entries = current.entries
                DiagnosticLog.shared.record(.queue, [.action: .label(.sync), .result: .label(.succeeded), .count: .number(current.pending.count)])
            }
            var pages = 0
            repeat {
                let feed: Feed = try await request(address, path: "/v1/feed?device_id=\(deviceID)&after=\(current.cursor)&limit=100", bearer: token)
                guard feed.server_id == current.serverID, feed.next_cursor >= current.cursor else { throw CooError.serverChanged }
                if idle, pages == 0, !feed.has_more, feed.items.isEmpty, feed.next_cursor == current.cursor,
                   verifiedEventRevision == connectionRevision, eventWarning == nil, errorText == nil,
                   current.eventBootstrapTarget == nil, let cursor = current.eventCursor,
                   (0...9_007_199_254_740_991).contains(cursor),
                   feed.coo_event_head?.cursor == String(cursor) { return }
                var received = 0
                var stateChanged = false
                for row in feed.items {
                    if row.kind == "message_state", let target = row.in_reply_to,
                       let index = current.entries.firstIndex(where: { $0.id == target }),
                       let state = row.state, current.entries[index].state != state {
                        current.entries[index].state = state
                        stateChanged = true
                    } else if ["user_message", "assistant_message"].contains(row.kind), !current.entries.contains(where: { $0.id == row.id }) {
                        current.entries.append(ChatEntry(id: row.id, kind: row.kind, text: row.text, createdAt: row.created_at,
                                                         state: row.state ?? "", sourceRef: row.source_ref))
                        received += 1
                    }
                }
                let entriesChanged = received > 0 || stateChanged
                if entriesChanged || current.cursor != feed.next_cursor {
                    current.cursor = feed.next_cursor
                    try save(current, endpoint: address)
                    history = current
                    if entriesChanged { entries = current.entries }
                }
                if received > 0 { DiagnosticLog.shared.record(.connection, [.action: .label(.feed), .result: .label(.succeeded), .count: .number(received)]) }
                pages += 1
                if !feed.has_more { break }
            } while pages < 10
            do {
                verifiedEventRevision = nil
                var eventPages = 0
                repeat {
                    let cursor = current.eventCursor ?? 0
                    let feed: EventFeed = try await request(address, path: "/v1/coo-events?after=\(cursor)&limit=100", bearer: token)
                    guard feed.server_id == current.serverID, feed.next_cursor >= cursor else { throw CooError.serverChanged }
                    guard feed.latest <= cursor || feed.next_cursor > cursor else { throw CooError.malformed }
                    if current.eventCursor == nil { current.eventBootstrapTarget = feed.latest }
                    let suppressThrough = current.eventBootstrapTarget
                    var rows = current.events ?? [], added: [RecordedEvent] = []
                    for value in feed.events {
                        guard let obj = value.object, let id = obj["cursor"]?.integer, id > cursor,
                              id <= feed.next_cursor else { throw CooError.malformed }
                        let encoded = try JSONEncoder().encode(value)
                        guard let original = String(data: encoded, encoding: .utf8) else { throw CooError.malformed }
                        if !rows.contains(where: { $0.id == id }) {
                            let event = RecordedEvent(id: id, source: obj["source"]?.string ?? "unknown",
                                type: obj["type"]?.string ?? "", timestamp: obj["ts"]?.string ?? "",
                                text: obj["text"]?.string ?? "", original: original)
                            rows.append(event); added.append(event)
                        }
                    }
                    if let boundary = current.eventBootstrapTarget, feed.next_cursor >= boundary { current.eventBootstrapTarget = nil }
                    // A nil cursor still needs its first baseline, even for an empty page at zero.
                    if current.eventCursor != feed.next_cursor || current.eventBootstrapTarget != suppressThrough {
                        current.events = rows
                        current.eventCursor = feed.next_cursor
                        try save(current, endpoint: address)
                        history = current
                    }
                    if !added.isEmpty {
                        events = rows
                        DiagnosticLog.shared.record(.connection, [.action: .label(.events), .result: .label(.succeeded), .count: .number(added.count)])
                    }
                    for event in added where suppressThrough == nil || event.id > (suppressThrough ?? 0) { WorldAlerts.shared.show(event, serverID: current.serverID) }
                    eventPages += 1
                    if feed.next_cursor >= feed.latest {
                        verifiedEventRevision = connectionRevision
                        break
                    }
                } while eventPages < 10
                if eventWarning != nil { eventWarning = nil }
            } catch {
                DiagnosticLog.shared.record(.connection, [.action: .label(.events), .result: .label(.failed)], throttle: true)
                let warning = "事件同步暂不可用：\(error.localizedDescription)"
                if eventWarning != warning { eventWarning = warning }
            }
            if connectionText != "已连接 Coo" {
                DiagnosticLog.shared.record(.connection, [.action: .label(.sync), .result: .label(.succeeded)])
                connectionText = "已连接 Coo"
            }
            if errorText != nil { errorText = nil }
        } catch {
            verifiedEventRevision = nil
            if connectionText != "连接中断 · 将重试" {
                DiagnosticLog.shared.record(.connection, [.action: .label(.sync), .result: .label(.failed), .count: .number(current.pending.count)])
                connectionText = "连接中断 · 将重试"
            }
            let message = error.localizedDescription
            if errorText != message { errorText = message }
        }
    }
}
