import SwiftUI
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import Combine

private enum Page: String, CaseIterable, Hashable {
    case chat, events, worlds, alerts, camera, model, connection, diagnostics, guide, about
    var title: String { switch self { case .chat: return "对话"; case .events: return "事件"; case .worlds: return "World 扩展"; case .alerts: return "World 提醒"; case .camera: return "摄像头观察"; case .model: return "模型与思考"; case .connection: return "连接 Coo"; case .diagnostics: return "诊断日志"; case .guide: return "使用指南"; case .about: return "关于" } }
    var symbol: String { switch self { case .chat: return "bubble.left.and.bubble.right"; case .events: return "clock.arrow.circlepath"; case .worlds: return "square.stack.3d.up"; case .alerts: return "bell.badge"; case .camera: return "camera.viewfinder"; case .model: return "slider.horizontal.3"; case .connection: return "link"; case .diagnostics: return "doc.text.magnifyingglass"; case .guide: return "book.closed"; case .about: return "info.circle" } }
    var guideKey: String? {
        switch self {
        case .chat: return "chat"
        case .events, .alerts: return "events"
        case .worlds: return "worlds"
        case .camera: return "camera"
        case .model: return "model"
        case .connection: return "connection"
        case .diagnostics: return "diagnostics"
        case .guide, .about: return nil
        }
    }
}

struct ContentView: View {
    @EnvironmentObject private var store: CooStore
    @State private var page: Page? = .chat
    @State private var guideChapter: GuideChapter?
    var body: some View {
        NavigationSplitView {
            List(selection: $page) {
                Section {
                    ForEach(Page.allCases, id: \.self) { item in
                        NavigationLink(value: item) { Label(item.title, systemImage: item.symbol) }
                    }
                } header: {
                    HStack(spacing: 10) {
                        Image("MilkMark").resizable().scaledToFit().frame(width: 34, height: 34).clipShape(RoundedRectangle(cornerRadius: 9))
                        VStack(alignment: .leading) { Text("奶coo").font(.headline); Text(store.connectionText).font(.caption).foregroundStyle(.secondary) }
                    }.textCase(nil).padding(.vertical, 8)
                }
            }.navigationTitle("奶coo")
        } detail: {
            NavigationStack {
                Group {
                    switch page ?? .chat {
                    case .chat: ChatView(showGuide: { page = .guide })
                    case .events: EventView()
                    case .worlds: WorldCatalogView()
                    case .alerts: WorldAlertsView()
                    case .camera: CameraObservationView()
                    case .model: ModelControlView()
                    case .connection: ConnectionView()
                    case .diagnostics: DiagnosticsView()
                    case .guide: GuideHomeView(select: { guideChapter = $0 })
                    case .about: AboutView()
                    }
                }.toolbar {
                    ToolbarItem(placement: .navigationBarTrailing) {
                        if let key = (page ?? .chat).guideKey, let chapter = GuideBook.chapter(key) {
                            Button { guideChapter = chapter } label: { Image(systemName: "questionmark.circle") }
                                .accessibilityLabel("查看本页使用说明")
                        }
                    }
                }
            }
        }.tint(Color(red: 0.21, green: 0.86, blue: 0.65))
            .sheet(item: $guideChapter) { chapter in
                NavigationStack {
                    GuideDetailView(chapter: chapter, open: { destination in
                        guideChapter = nil
                        if let next = Page(rawValue: destination) { page = next }
                    }).toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("关闭") { guideChapter = nil } }
                    }
                }.preferredColorScheme(.dark).tint(Color(red: 0.21, green: 0.86, blue: 0.65))
            }
            .background(GeometryReader { geometry in
                Color.clear.onAppear { recordSize(geometry.size) }
                    .onChange(of: geometry.size) { size in recordSize(size) }
            })
    }
    @MainActor private func recordSize(_ size: CGSize) {
        DiagnosticLog.shared.record(.layout, [.width: .number(Int(size.width)), .height: .number(Int(size.height))], throttle: true)
    }
}

private struct ChatView: View {
    @EnvironmentObject private var store: CooStore
    let showGuide: () -> Void
    @State private var selection: PhotosPickerItem?
    @State private var camera = false
    @State private var voice = false
    @State private var filePicker = false
    @State private var keyboardVisible = false
    @AppStorage("coo.petInChat") private var petInChat = true
    var body: some View {
        VStack(spacing: 0) {
            if petInChat && !store.endpoint.isEmpty {
                PetStage(events: store.events, entries: store.entries).id(store.endpoint + ":" + String(store.connectionRevision))
                    .frame(height: keyboardVisible ? 80 : 150).clipped().animation(.easeOut(duration: 0.25), value: keyboardVisible)
                    .background(Color.white.opacity(0.03), in: RoundedRectangle(cornerRadius: 16)).padding(.horizontal, 16)
            }
            HStack(spacing: 6) {
                Circle().fill(store.connectionText == "已连接 Coo" ? .green : .orange).frame(width: 6, height: 6)
                Text(store.connectionText).font(.caption).foregroundStyle(.secondary)
                Spacer()
            }.padding(.horizontal, 18).padding(.vertical, 9)
            if let error = store.errorText {
                Text(error).font(.caption).foregroundStyle(.orange).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.bottom, 8)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 15) {
                        if store.entries.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("在这里，和 Coo 说话。 ").font(.title2.weight(.semibold))
                                Text("先到“连接 Coo”扫码或填写连接码。消息会先保存在本机，再发送给主机。")
                                    .font(.subheadline).foregroundStyle(.secondary)
                                Button("查看使用指南", action: showGuide).font(.subheadline.weight(.semibold)).padding(.top, 4)
                            }.padding(.top, 30).padding(.bottom, 20)
                        }
                        ForEach(store.entries) { item in
                            MessageRow(item: item).id(item.id)
                        }
                    }.padding(.horizontal, 18).padding(.bottom, 16).frame(maxWidth: 760, alignment: .leading)
                }
                .onChange(of: store.entries.count) { _ in
                    guard let last = store.entries.last else { return }
                    withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(last.id, anchor: .bottom) }
                }
            }
            Divider()
            if let photo = store.preparedPhoto {
                HStack {
                    Label("图片已准备好", systemImage: "photo")
                    Spacer()
                    Button("取消") { store.preparedPhoto = nil }
                    Button("发送") { Task { if await store.sendMedia(photo, mime: "image/jpeg", label: "[图片]") { store.preparedPhoto = nil } } }
                        .disabled(!store.canSend)
                }.font(.caption).padding(.horizontal, 18).padding(.top, 10)
            }
            if let file = store.preparedFile {
                HStack {
                    Label(file.name, systemImage: "doc").lineLimit(1)
                    Spacer()
                    Button("取消") { store.preparedFile = nil }
                    Button("发送") {
                        Task { if await store.sendMedia(file.data, mime: file.mime, label: "[文件] " + file.name, fileName: file.name) { store.preparedFile = nil } }
                    }.disabled(!store.canSend)
                }.font(.caption).padding(.horizontal, 18).padding(.top, 10)
            }
            ScrollView(.horizontal, showsIndicators: false) { HStack(spacing: 22) {
                PhotosPicker(selection: $selection, matching: .images) { Label("相册", systemImage: "photo") }
                Button { camera = true } label: { Label("拍照", systemImage: "camera") }
                    .disabled(!UIImagePickerController.isSourceTypeAvailable(.camera))
                Button { voice = true } label: { Label("录音", systemImage: "mic") }
                Button { filePicker = true } label: { Label("文件", systemImage: "paperclip") }.disabled(!store.filesSupported)
                Button { petInChat.toggle() } label: { Label(petInChat ? "隐藏小人" : "显示小人", systemImage: "sparkles") }
            }.font(.caption).padding(.horizontal, 18).padding(.top, 10) }
            HStack(alignment: .bottom, spacing: 10) {
                TextField("说点什么…", text: $store.draft, axis: .vertical)
                    .lineLimit(1...5).padding(12).background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 18))
                Button { Task { await store.send() } } label: {
                    Image(systemName: "arrow.up").font(.headline).frame(width: 42, height: 42)
                        .background(Color(red: 0.16, green: 0.76, blue: 0.53), in: Circle()).foregroundStyle(.black)
                }.disabled(store.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.draft.utf16.count > 32000 || !store.canSend)
                    .accessibilityLabel("发送消息")
            }.padding(.horizontal, 16).padding(.vertical, 12)
        }.navigationTitle("对话").navigationBarTitleDisplayMode(.inline)
            .onChange(of: selection) { item in
                guard let item = item else { return }
                Task {
                    do {
                        guard let data = try await item.loadTransferable(type: Data.self) else { throw CooError.mediaInvalid }
                        store.preparedPhoto = try ImagePreparation.jpeg(data)
                    } catch { DiagnosticLog.shared.record(.media, [.action: .label(.prepare), .category: .label(.image), .result: .label(.failed), .code: .number((error as NSError).code)]); store.errorText = error.localizedDescription }
                    selection = nil
                }
            }
            .sheet(isPresented: $camera) {
                CameraPhotoPicker { data in
                    do { store.preparedPhoto = try ImagePreparation.jpeg(data) }
                    catch { DiagnosticLog.shared.record(.media, [.action: .label(.prepare), .category: .label(.image), .result: .label(.failed), .code: .number((error as NSError).code)]); store.errorText = error.localizedDescription }
                }
            }
            .sheet(isPresented: $voice) { VoiceRecorderView().environmentObject(store) }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardVisible = true }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardVisible = false }
            .fileImporter(isPresented: $filePicker, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
                do {
                    guard let url = try result.get().first else { return }
                    let access = url.startAccessingSecurityScopedResource()
                    defer { if access { url.stopAccessingSecurityScopedResource() } }
                    let info = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .isRegularFileKey])
                    guard info.isRegularFile == true else { throw CooError.mediaInvalid }
                    guard let size = info.fileSize, size > 0, size <= 8 * 1024 * 1024 else { throw CooError.mediaTooLarge }
                    let name = url.lastPathComponent
                    store.preparedFile = PreparedFile(data: try Data(contentsOf: url), mime: info.contentType?.preferredMIMEType ?? "application/octet-stream", name: name)
                } catch { DiagnosticLog.shared.record(.media, [.action: .label(.prepare), .category: .label(.file), .result: .label(.failed), .code: .number((error as NSError).code)]); store.errorText = error.localizedDescription }
            }
    }
}

private struct MessageRow: View {
    let item: ChatEntry
    var mine: Bool { item.kind == "user_message" }
    var state: String {
        switch item.state { case "pending": return "等待发送"; case "accepted": return "主机已接收"; case "delivered": return "已进入 Coo"; case "discarded": return "未进入对话"; default: return "" }
    }
    var body: some View {
        HStack(alignment: .bottom) {
            if mine { Spacer(minLength: 35) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 5) {
                Text(mine ? "我" : "Coo").font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                Text(item.text)
                    .textSelection(.enabled).padding(.horizontal, 14).padding(.vertical, 11)
                    .background(mine ? Color(red: 0.10, green: 0.37, blue: 0.28) : Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 17))
                if let ref = item.sourceRef, ref.hasPrefix("coo-media:") {
                    AttachmentView(id: String(ref.dropFirst("coo-media:".count)))
                }
                if !state.isEmpty { Text(state).font(.caption2).foregroundStyle(.secondary) }
            }
            if !mine { Spacer(minLength: 35) }
        }
    }
}

private struct EventView: View {
    @EnvironmentObject private var store: CooStore
    var body: some View {
        List {
            if let warning = store.eventWarning { Text(warning).font(.caption).foregroundStyle(.orange) }
            if store.events.isEmpty { Text("还没有同步到 Coo 的事件。事件记录不会自动变成对话输入。 ").foregroundStyle(.secondary) }
            ForEach(store.events.reversed()) { event in
                NavigationLink {
                    ScrollView { Text(event.original).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding() }
                        .navigationTitle(event.source).navigationBarTitleDisplayMode(.inline)
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack { Text(event.source).font(.caption.weight(.semibold)).foregroundStyle(.mint); Spacer(); Text(event.timestamp).font(.caption2).foregroundStyle(.secondary) }
                        Text(event.text.isEmpty ? event.type : event.text).font(.subheadline).lineLimit(3)
                    }.padding(.vertical, 4)
                }
            }
        }.navigationTitle("事件").navigationBarTitleDisplayMode(.inline)
    }
}

private struct ConnectionView: View {
    @EnvironmentObject private var store: CooStore
    @State private var address = ""
    @State private var code = ""
    @State private var scanning = false
    var body: some View {
        Form {
            Section {
                Text("在电脑的 Coo 扩展页面打开“苹果设备扫码连接”，然后扫描二维码。")
                    .foregroundStyle(.secondary)
                Button { scanning = true } label: { Label("扫描连接码", systemImage: "qrcode.viewfinder") }
            } header: { Text("连接一台主机") }
            Section("手动填写") {
                TextField("主机地址，例如 http://192.0.2.2:7801", text: $address)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                TextField("一次性连接码", text: $code).textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("连接") { Task { await store.pair(address: address, code: code) } }
                    .disabled(address.isEmpty || code.isEmpty || store.working || store.synchronizing)
            }
            Section("当前连接") {
                Text(store.connectionText)
                if !store.endpoint.isEmpty { Text(store.endpoint).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                if let error = store.errorText { Text(error).foregroundStyle(.orange) }
                if !store.filesSupported { Text("视频和文件需要主机升级到本地奶coo 0.3.24。 ").font(.caption).foregroundStyle(.secondary) }
                Text("局域网 HTTP 没有传输加密。跨公网连接请先使用 HTTPS 或可信 VPN。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }.navigationTitle("连接 Coo").navigationBarTitleDisplayMode(.inline)
            .onAppear { if address.isEmpty { address = store.endpoint } }
            .sheet(isPresented: $scanning) {
                ScannerView { result in
                    scanning = false
                    if let url = URL(string: result) { Task { await store.pair(url: url) } }
                }
            }
    }
}

private struct AboutView: View {
    var body: some View {
        Form {
            Section("奶coo · 苹果端") {
                Text("使用同一个 Coo 主机，随时接续对话。")
                Text("文字、图片、语音和小文件使用连接的 Coo。小人和摄像头观察目前仅在应用前台运行。")
                    .foregroundStyle(.secondary)
            }
            Section("屏幕") {
                Text("界面会随窗口和屏幕宽度变化，展开折叠时保留当前草稿。")
                Text("跨应用悬浮小人受到 iOS 系统限制，不能保证与 Android 相同。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }.navigationTitle("关于").navigationBarTitleDisplayMode(.inline)
    }
}
