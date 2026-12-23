import Foundation

// Closed sets keep message bodies, URLs, credentials, and media out of diagnostics.
enum DiagnosticEvent: String {
    case app = "应用", connection = "连接", request = "请求", queue = "待发队列"
    case media = "媒体", camera = "摄像头", pet = "小人", layout = "界面", notification = "通知"
}

enum DiagnosticField: String {
    case action = "动作", result = "结果", category = "类别", code = "错误码", status = "HTTP状态"
    case duration = "耗时毫秒", size = "字节数", count = "数量", width = "宽度pt", height = "高度pt"
    case interval = "间隔秒", adaptive = "变化检测", proactive = "主动回应"
}

enum DiagnosticLabel: String {
    case started = "开始", succeeded = "成功", failed = "失败", stopped = "停止", denied = "未授权"
    case active = "前台", inactive = "暂时不活跃", background = "后台"
    case pair = "配对", health = "连接检查", message = "消息", media = "媒体", feed = "对话同步"
    case events = "事件同步", camera = "摄像头通道", pet = "小人通道", model = "模型设置", world = "扩展", other = "其他"
    case send = "发送", receive = "接收", sync = "同步", prepare = "准备", touch = "互动", render = "显示"
    case front = "前摄", back = "后摄", image = "图片", audio = "语音", video = "视频", file = "文件"
    case network = "网络", http = "主机响应", decode = "数据格式", local = "本机", permission = "权限", cancelled = "取消"
    case phone = "手机", tablet = "平板", unknown = "未知"
}

enum DiagnosticValue {
    case label(DiagnosticLabel), number(Int), flag(Bool)
    var text: String {
        switch self {
        case .label(let value): return value.rawValue
        case .number(let value): return String(value)
        case .flag(let value): return value ? "开" : "关"
        }
    }
}

enum DiagnosticFormat {
    static func line(_ event: DiagnosticEvent, at date: Date, fields: [DiagnosticField: DiagnosticValue]) -> String {
        let clock = ISO8601DateFormatter()
        clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        clock.timeZone = .current
        let detail = fields.sorted { $0.key.rawValue < $1.key.rawValue }
            .map { "\($0.key.rawValue)=\($0.value.text)" }.joined(separator: " | ")
        return "\(clock.string(from: date)) | \(event.rawValue)" + (detail.isEmpty ? "" : " | " + detail) + "\n"
    }
    // Classify, never retain the path itself or its query parameters.
    static func operation(path: String) -> DiagnosticLabel {
        let name = String(path.split(separator: "?", maxSplits: 1).first ?? "")
        if name == "/v1/ios/pair" { return .pair }
        if name == "/v1/health" { return .health }
        if name == "/v1/messages" { return .message }
        if name == "/v1/media" { return .media }
        if name == "/v1/feed" { return .feed }
        if name == "/v1/coo-events" { return .events }
        if name.hasPrefix("/v1/camera/") { return .camera }
        if name.hasPrefix("/v1/pet/") { return .pet }
        if name == "/v1/model" { return .model }
        if name.hasPrefix("/v1/world-") { return .world }
        return .other
    }
    static func media(mime: String, isFile: Bool) -> DiagnosticLabel {
        if isFile { return .file }
        if mime.hasPrefix("image/") { return .image }
        if mime.hasPrefix("audio/") { return .audio }
        if mime.hasPrefix("video/") { return .video }
        return .file
    }
}

enum DiagnosticSnapshot {
    static func create(source: URL, directory: URL) throws -> (url: URL, text: String) {
        let original = try Data(contentsOf: source)
        guard let text = String(data: original, encoding: .utf8), Data(text.utf8) == original else { throw CocoaError(.fileReadCorruptFile) }
        let target = directory.appendingPathComponent("奶coo-诊断日志-\(UUID().uuidString.prefix(8)).txt")
        try original.write(to: target, options: .atomic)
        guard try Data(contentsOf: target) == original else { throw CocoaError(.fileWriteUnknown) }
        return (target, text)
    }
}
