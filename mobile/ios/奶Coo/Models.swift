import Foundation

enum CooError: LocalizedError {
    case address, pairing, keychain, serverChanged, server(String), malformed, disk, mediaInvalid, mediaTooLarge, busy
    var errorDescription: String? {
        switch self {
        case .address: return "地址无效，请输入完整的 http:// 或 https:// 地址。"
        case .pairing: return "连接码无效或已过期，请在电脑上重新生成。"
        case .keychain: return "无法将连接凭据存入设备钥匙串。"
        case .serverChanged: return "这个地址对应的主机身份与原记录不同；已暂停连接以保留原记录。"
        case .server(let message): return "连接失败：\(message)"
        case .malformed: return "主机返回的内容不完整。"
        case .disk: return "本机保存失败；消息尚未加入发送队列。"
        case .mediaInvalid: return "附件不可用或校验失败。"
        case .mediaTooLarge: return "附件超过 8 MiB，请选择较小的文件。"
        case .busy: return "连接正在同步，请稍后再试。"
        }
    }
}

struct PairResponse: Decodable { let `protocol`: String; let server_id: String; let token: String }
struct Health: Decodable { let `protocol`: String; let server_id: String; let ok: Bool; let files: Bool? }
struct Ack: Decodable { let id: String; let state: String }
struct Feed: Decodable {
    let server_id: String; let items: [FeedItem]; let next_cursor: Int; let has_more: Bool
    let coo_event_head: EventHead?

    struct EventHead: Decodable {
        let cursor: String?
        init(from decoder: Decoder) {
            cursor = try? decoder.singleValueContainer().decode(String.self)
        }
    }
}
struct FeedItem: Decodable {
    let id: String; let kind: String; let text: String; let created_at: String
    let in_reply_to: String?; let state: String?; let source_ref: String?
}
struct ChatEntry: Codable, Identifiable {
    let id: String; let kind: String; let text: String; let createdAt: String
    var state: String; let sourceRef: String?
}
struct PendingMessage: Codable, Identifiable {
    let id: String; let device_id: String; let text: String; let created_at: String
    var mime: String? = nil; var sha256: String? = nil
    var touchKind: String? = nil
    var fileName: String? = nil
}
struct LocalHistory: Codable {
    var serverID: String
    var cursor: Int = 0
    var entries: [ChatEntry] = []
    var pending: [PendingMessage] = []
    // Optional properties keep histories written by 0.1.0 readable.
    var eventCursor: Int? = nil
    var eventBootstrapTarget: Int? = nil
    var events: [RecordedEvent]? = nil
    var supportsFiles: Bool? = nil
}

struct MediaPayload: Codable {
    let mime: String; let sha256: String; let data: Data; var fileName: String? = nil
}
struct MediaResponse: Decodable {
    let id: String; let device_id: String; let mime: String; let sha256: String; let data: String; let file_name: String?
}
struct PreparedFile { let data: Data; let mime: String; let name: String }
struct RecordedEvent: Codable, Identifiable {
    let id: Int; let source: String; let type: String; let timestamp: String; let text: String; let original: String
}

enum JSONValue: Codable {
    case object([String: JSONValue]), array([JSONValue]), string(String), integerNumber(Int64), number(Double), bool(Bool), null
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Int64.self) { self = .integerNumber(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([String: JSONValue].self) { self = .object(v) }
        else { self = .array(try c.decode([JSONValue].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .object(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .integerNumber(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }
    var object: [String: JSONValue]? { if case .object(let v) = self { return v }; return nil }
    var string: String? { if case .string(let v) = self { return v }; return nil }
    var integer: Int? {
        if case .integerNumber(let v) = self, v >= 0, v <= Int64(Int.max) { return Int(v) }
        if case .number(let v) = self, v.isFinite, v >= 0, v <= Double(Int32.max), v.rounded() == v { return Int(v) }
        return nil
    }
}
struct EventFeed: Decodable {
    let server_id: String; let events: [JSONValue]; let next_cursor: Int; let latest: Int
}
struct CameraConfig: Codable {
    let ok: Bool; let quality: String; let interval_sec: Int; let adaptive: Bool; let proactive: Bool; let revision: Int
}
struct CameraFrameResult: Decodable { let ok: Bool; let model_accepts_image: Bool; let proactive_delivered: Bool; let proactive_pending: Bool; let revision: Int }
struct BasicResult: Decodable { let ok: Bool }
struct CameraLink { let endpoint: String; let token: String; let deviceID: String }
struct ModelProvider: Decodable, Identifiable {
    let id: String; let model: String?; let ready: Bool; let active: Bool
}
struct ModelOption: Decodable, Identifiable { let id: String; let name: String }
struct ModelState: Decodable {
    let active_provider: String?; let selected_provider: String; let providers: [ModelProvider]
    let model: String; let effort: String; let revision: String; let multimodal: Bool
    let models: [ModelOption]; let efforts: [String]; let model_error: String?
}
struct CooWorld: Decodable, Identifiable {
    let id: String; let label: String; let status: String; let visible: Bool
    let package: String?; let version: String?; let package_state: String?
}
struct WorldLibrary: Decodable { let worlds: [CooWorld] }
struct MarketEntry: Decodable, Identifiable {
    var id: String { name }
    let name: String; let label: String; let description: String; let version: String
    let author: String; let license: String; let installed: Bool
}
struct WorldMarket: Decodable { let hits: [MarketEntry]; let partial: Bool }

enum CooEndpoint {
    static func normalize(_ raw: String) throws -> String {
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: cleaned),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { throw CooError.address }
        parts.scheme = scheme; parts.path = ""
        guard let result = parts.string else { throw CooError.address }
        return result
    }

    static func parsePairURL(_ url: URL) throws -> (String, String) {
        guard url.scheme == "coomilk", url.host == "pair",
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let endpoint = parts.queryItems?.first(where: { $0.name == "endpoint" })?.value,
              let code = parts.queryItems?.first(where: { $0.name == "code" })?.value,
              !code.isEmpty else { throw CooError.pairing }
        return (try normalize(endpoint), code)
    }
}
