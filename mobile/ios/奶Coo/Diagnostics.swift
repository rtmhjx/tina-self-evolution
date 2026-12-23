import SwiftUI
import UIKit
import CoreTransferable
import UniformTypeIdentifiers

private struct DiagnosticShare: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(exportedContentType: .plainText) { item in SentTransferredFile(item.url) }
    }
}

@MainActor final class DiagnosticLog: ObservableObject {
    static let shared = DiagnosticLog()
    @Published private(set) var files: [URL] = []
    @Published private(set) var preview = ""
    @Published private(set) var snapshot: URL?
    @Published private(set) var message = ""
    private var directory: URL?
    private var current: URL?
    private var bytesWritten = 0
    private let maxBytes = 2 * 1024 * 1024
    private var lastRepeated: [String: Date] = [:]

    private init() {
        do {
            let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            let folder = base.appendingPathComponent("Diagnostics", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            directory = folder
            try openSegment()
            record(.app, [.action: .label(.started)])
        } catch { message = "日志暂时无法写入，请检查手机存储空间。" }
    }

    private func numericVersion(_ value: String?) -> String {
        let s = value ?? ""
        return !s.isEmpty && s.count <= 30 && s.unicodeScalars.allSatisfy { CharacterSet(charactersIn: "0123456789.").contains($0) } ? s : "未知"
    }
    private func openSegment() throws {
        guard let directory = directory else { throw CocoaError(.fileNoSuchFile) }
        let clock = DateFormatter(); clock.locale = Locale(identifier: "en_US_POSIX")
        clock.dateFormat = "yyyyMMdd-HHmmss-SSS"
        let name = "奶coo-\(clock.string(from: Date()))-\(UUID().uuidString.prefix(8)).txt"
        let destination = directory.appendingPathComponent(name)
        let app = numericVersion(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
        let build = numericVersion(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
        let os = numericVersion(UIDevice.current.systemVersion)
        let kind = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        let header = """
        奶coo 诊断日志（明文）
        应用版本：\(app)（\(build)）；设备类型：\(kind)；iOS：\(os)
        记录操作时间、连接结果、错误代码、媒体类型及大小、画面尺寸等；不记录聊天正文、地址、密钥、配对码或媒体内容。
        请查看内容后，自行决定是否分享。分享不会自动发送。

        """
        let data = Data(header.utf8)
        try data.write(to: destination, options: .atomic)
        current = destination; bytesWritten = data.count
        reload()
    }

    func record(_ event: DiagnosticEvent, _ fields: [DiagnosticField: DiagnosticValue] = [:], throttle: Bool = false) {
        let now = Date()
        if throttle {
            let fingerprint = event.rawValue + fields.filter { $0.key != .duration }.sorted { $0.key.rawValue < $1.key.rawValue }
                .map { $0.key.rawValue + $0.value.text }.joined()
            if let previous = lastRepeated[fingerprint], now.timeIntervalSince(previous) < 30 { return }
            lastRepeated[fingerprint] = now
        }
        do {
            let data = Data(DiagnosticFormat.line(event, at: now, fields: fields).utf8)
            if bytesWritten + data.count > maxBytes { try openSegment() }
            guard let current = current else { return }
            let handle = try FileHandle(forWritingTo: current)
            defer { try? handle.close() }
            try handle.seekToEnd(); try handle.write(contentsOf: data)
            bytesWritten += data.count
        } catch { message = "日志暂时无法写入，请检查手机存储空间。" }
    }

    func reload() {
        guard let directory = directory else { files = []; return }
        files = ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension == "txt" }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    // Preview and share the exact same immutable file, not the still-growing log.
    func prepare(_ source: URL) {
        snapshot = nil; preview = ""
        guard files.contains(source) else { message = "找不到所选日志，请刷新列表。"; return }
        do {
            let prepared = try DiagnosticSnapshot.create(source: source, directory: FileManager.default.temporaryDirectory)
            preview = prepared.text; snapshot = prepared.url; message = "预览就是将要分享的文件；日志继续增长时可点刷新。"
        } catch { message = "无法生成日志预览，请检查手机存储空间。" }
    }
}

@MainActor struct DiagnosticsView: View {
    @ObservedObject private var log = DiagnosticLog.shared
    @State private var selection = ""

    private func showSelected() {
        if let source = log.files.first(where: { $0.lastPathComponent == selection }) { log.prepare(source) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 7) {
                    Text("把问题带给我们").font(.title2.weight(.semibold))
                    Text("复现问题后打开这里，先查看，再选择分享日志。不会自动发送。")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                if !log.files.isEmpty {
                    Picker("选择记录", selection: $selection) {
                        ForEach(log.files, id: \.self) { url in Text(url.lastPathComponent).tag(url.lastPathComponent) }
                    }.pickerStyle(.menu)
                    HStack(spacing: 12) {
                        Button { log.reload(); showSelected() } label: { Label("刷新预览", systemImage: "arrow.clockwise") }
                        if let snapshot = log.snapshot {
                            ShareLink(item: DiagnosticShare(url: snapshot), preview: SharePreview("奶coo 诊断日志")) {
                                Label("分享明文日志", systemImage: "square.and.arrow.up")
                            }
                        }
                    }.buttonStyle(.bordered)
                }
                if !log.message.isEmpty { Text(log.message).font(.caption).foregroundStyle(.secondary) }
                Text("日志包含系统版本、发生时间、连接状态和错误代码，不含对话正文、配对码、主机地址、密钥或照片录音。请连同复现步骤和期望结果一起反馈。")
                    .font(.caption).foregroundStyle(.secondary)
                Text(log.preview.isEmpty ? "暂无可预览的日志。" : log.preview)
                    .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(14)
                    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 14))
            }.frame(maxWidth: 760, alignment: .leading).padding(18)
        }.navigationTitle("诊断日志").navigationBarTitleDisplayMode(.inline)
            .onAppear {
                log.reload()
                if selection.isEmpty { selection = log.files.first?.lastPathComponent ?? "" }
                showSelected()
            }
            .onChange(of: selection) { _ in showSelected() }
    }
}
