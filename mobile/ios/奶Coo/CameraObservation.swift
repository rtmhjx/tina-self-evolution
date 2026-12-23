import SwiftUI
import AVFoundation
import UIKit
import ImageIO

@MainActor final class CameraObserver: NSObject, ObservableObject, AVCapturePhotoCaptureDelegate {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "net.tina.coomobile.camera")
    private let output = AVCapturePhotoOutput()
    private var loop: Task<Void, Never>?
    private var upload: Task<Void, Never>?
    private var link: CameraLink?
    private var sessionID = ""
    private var generation = 0
    private var captureGenerations: [Int64: Int] = [:]
    private var inFlight = false
    private var baseline: [UInt8]?
    private var lastCapture: Date = .distantPast
    @Published var running = false
    @Published var starting = false
    @Published var message = "摄像头未开启"
    @Published var config: CameraConfig?
    @Published var facing: AVCaptureDevice.Position = .front

    func start(store: CooStore, quality: String, interval: Int, adaptive: Bool, proactive: Bool) async {
        guard !starting, !running else { return }
        DiagnosticLog.shared.record(.camera, [.action: .label(.started), .interval: .number(interval), .adaptive: .flag(adaptive), .proactive: .flag(proactive)])
        starting = true; generation += 1; let attempt = generation
        defer { starting = false }
        guard await AVCaptureDevice.requestAccess(for: .video) else { DiagnosticLog.shared.record(.camera, [.result: .label(.denied), .category: .label(.permission)]); message = "请在系统设置中允许使用摄像头。"; return }
        guard generation == attempt else { return }
        let id = UUID().uuidString.lowercased()
        var target: CameraLink?
        do {
            let selected = try store.cameraLink(); target = selected
            let settings = try await store.cameraStart(link: selected, id: id, quality: quality, interval: interval, adaptive: adaptive, proactive: proactive)
            guard generation == attempt else { try? await store.cameraStop(link: selected, id: id); return }
            try await configure(position: facing)
            guard generation == attempt else { closeCamera(); try? await store.cameraStop(link: selected, id: id); return }
            link = selected; sessionID = id; config = settings; baseline = nil; running = true; inFlight = false; lastCapture = .distantPast
            message = "摄像头已开启 · 仅前台运行"
            DiagnosticLog.shared.record(.camera, [.action: .label(facing == .front ? .front : .back), .result: .label(.succeeded)])
            loop = Task { await poll(store: store, attempt: attempt) }
        } catch {
            DiagnosticLog.shared.record(.camera, [.action: .label(.started), .result: .label(.failed), .code: .number((error as NSError).code)])
            closeCamera()
            if let selected = target { try? await store.cameraStop(link: selected, id: id) }
            if generation == attempt { message = error.localizedDescription }
        }
    }
    private func configure(position: AVCaptureDevice.Position) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async { [session, output] in
                do {
                    guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position) else { throw CooError.server("找不到这个摄像头") }
                    let input = try AVCaptureDeviceInput(device: camera)
                    session.beginConfiguration()
                    for existing in session.inputs { session.removeInput(existing) }
                    guard session.canAddInput(input) else { session.commitConfiguration(); throw CooError.server("无法连接摄像头") }
                    session.addInput(input)
                    if !session.outputs.contains(output) {
                        guard session.canAddOutput(output) else { session.commitConfiguration(); throw CooError.server("无法读取摄像头") }
                        session.addOutput(output)
                    }
                    session.commitConfiguration()
                    if !session.isRunning { session.startRunning() }
                    continuation.resume()
                } catch { continuation.resume(throwing: error) }
            }
        }
    }
    private func closeCamera() { queue.async { [session] in if session.isRunning { session.stopRunning() } } }
    func stop(store: CooStore) async {
        if running || starting || link != nil { DiagnosticLog.shared.record(.camera, [.result: .label(.stopped)]) }
        generation += 1; loop?.cancel(); loop = nil; upload?.cancel(); upload = nil
        let oldLink = link, oldID = sessionID
        link = nil; sessionID = ""; running = false; inFlight = false; config = nil; baseline = nil; captureGenerations.removeAll()
        closeCamera(); message = "摄像头已停止"
        if let oldLink = oldLink, !oldID.isEmpty { try? await store.cameraStop(link: oldLink, id: oldID) }
    }
    func switchCamera(store: CooStore) async {
        guard running else { facing = facing == .front ? .back : .front; return }
        let next: AVCaptureDevice.Position = facing == .front ? .back : .front
        do { try await configure(position: next); facing = next; DiagnosticLog.shared.record(.camera, [.action: .label(next == .front ? .front : .back), .result: .label(.succeeded)]) }
        catch { DiagnosticLog.shared.record(.camera, [.result: .label(.failed), .code: .number((error as NSError).code)]); message = error.localizedDescription; await stop(store: store) }
    }
    func update(store: CooStore, quality: String, interval: Int, adaptive: Bool, proactive: Bool) async {
        guard let link = link, running else { return }
        do {
            let result = try await store.cameraControl(link: link, id: sessionID, patch: ["quality": quality,
                "interval_sec": interval, "adaptive": adaptive, "proactive": proactive])
            config = result; message = "设置已同步到 Coo"
            DiagnosticLog.shared.record(.camera, [.action: .label(.sync), .result: .label(.succeeded), .interval: .number(interval), .adaptive: .flag(adaptive), .proactive: .flag(proactive)])
        } catch { DiagnosticLog.shared.record(.camera, [.action: .label(.sync), .result: .label(.failed), .code: .number((error as NSError).code)]); message = error.localizedDescription }
    }
    private func poll(store: CooStore, attempt: Int) async {
        var lastControl = Date.distantPast
        while !Task.isCancelled, generation == attempt, running, let currentLink = link {
            do {
                if Date().timeIntervalSince(lastControl) >= 5 {
                    let latest = try await store.cameraControl(link: currentLink, id: sessionID)
                    guard generation == attempt else { return }
                    config = latest; lastControl = Date()
                }
                if let config = config, !inFlight, Date().timeIntervalSince(lastCapture) >= Double(config.interval_sec) {
                    inFlight = true; lastCapture = Date()
                    let settings = AVCapturePhotoSettings()
                    captureGenerations[settings.uniqueID] = attempt
                    queue.async { [output, weak self] in
                        guard let self = self else { return }
                        output.capturePhoto(with: settings, delegate: self)
                    }
                }
            } catch { if generation == attempt { message = "摄像头连接中断：\(error.localizedDescription)"; await stop(store: store) }; return }
            do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { return }
        }
    }
    nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let data = photo.fileDataRepresentation()
        let captureID = photo.resolvedSettings.uniqueID
        Task { @MainActor [weak self] in
            guard let self = self, let capturedGeneration = self.captureGenerations.removeValue(forKey: captureID),
                  capturedGeneration == self.generation else { return }
            guard let data = data, error == nil else { DiagnosticLog.shared.record(.camera, [.action: .label(.prepare), .result: .label(.failed)]); self.inFlight = false; self.message = "摄像头采样失败"; return }
            self.deliver(data)
        }
    }
    private func deliver(_ raw: Data) {
        guard running, let link = link, let config = config else { inFlight = false; return }
        let attempt = generation, id = sessionID, capturedAt = ISO8601DateFormatter().string(from: Date())
        let dimension = config.quality == "low" ? 640 : config.quality == "high" ? 1600 : 1024
        let compression: CGFloat = config.quality == "low" ? 0.5 : config.quality == "high" ? 0.85 : 0.7
        upload = Task { [weak self] in
            guard let self = self else { return }
            defer { if self.generation == attempt { self.inFlight = false } }
            do {
                let jpeg = try ImagePreparation.jpeg(raw, maxDimension: dimension, quality: compression)
                let signature = Self.signature(jpeg)
                let changed: Bool
                if config.adaptive, let signature = signature, let baseline = self.baseline {
                    let total = zip(signature, baseline).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
                    changed = total / max(1, signature.count) >= 10
                } else { changed = true }
                guard !Task.isCancelled, self.generation == attempt else { return }
                let result = try await self.storeForCameraFrame(link, id, jpeg, capturedAt, changed)
                guard !Task.isCancelled, self.generation == attempt else { return }
                if result.proactive_delivered { self.baseline = signature }
                self.message = result.model_accepts_image ? "画面已更新 · \(config.proactive ? "按变化主动提醒" : "等待 Coo 按需查看")" : "画面已更新 · 当前模型未确认能看图"
            } catch { if self.generation == attempt { DiagnosticLog.shared.record(.camera, [.action: .label(.send), .result: .label(.failed), .code: .number((error as NSError).code)], throttle: true); self.message = error.localizedDescription } }
        }
    }
    // Set by the view, so the media callback never discovers a different current host.
    var storeForCameraFrame: (CameraLink, String, Data, String, Bool) async throws -> CameraFrameResult = { _, _, _, _, _ in throw CooError.server("摄像头通道不可用") }
    private static func signature(_ data: Data) -> [UInt8]? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        var pixels = [UInt8](repeating: 0, count: 16 * 16)
        let ok = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 16,
                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.interpolationQuality = .low; context.draw(image, in: CGRect(x: 0, y: 0, width: 16, height: 16)); return true
        }
        return ok ? pixels : nil
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    func makeUIView(context: Context) -> CameraPreviewBox { let view = CameraPreviewBox(); view.layerView.session = session; view.layerView.videoGravity = .resizeAspectFill; return view }
    func updateUIView(_ uiView: CameraPreviewBox, context: Context) { uiView.layerView.session = session }
}
private final class CameraPreviewBox: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var layerView: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
}

struct CameraObservationView: View {
    @EnvironmentObject private var store: CooStore
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var camera = CameraObserver()
    @State private var quality = "balanced"
    @State private var interval = 10
    @State private var adaptive = true
    @State private var proactive = false
    var body: some View {
        Form {
            Section {
                CameraPreview(session: camera.session).frame(height: 260).clipShape(RoundedRectangle(cornerRadius: 18)).overlay(alignment: .topLeading) {
                    Text(camera.running ? "正在观察" : "未开启").font(.caption.weight(.semibold)).padding(8).background(.ultraThinMaterial, in: Capsule()).padding(10)
                }
                Text(camera.message).font(.caption).foregroundStyle(.secondary)
                if camera.running {
                    Button("停止观察", role: .destructive) { Task { await camera.stop(store: store) } }
                    Button("切换前后摄像头") { Task { await camera.switchCamera(store: store) } }
                } else {
                    Button("开启摄像头观察") { Task { await camera.start(store: store, quality: quality, interval: interval, adaptive: adaptive, proactive: proactive) } }
                        .disabled(camera.starting)
                }
            } footer: { Text("离开此页或切到后台时自动停止。Coo 只能查看你开启后发送的最新画面。") }
            Section("画质与频率") {
                Picker("画质", selection: $quality) { Text("省流").tag("low"); Text("均衡").tag("balanced"); Text("清晰").tag("high") }
                Stepper("间隔：\(interval) 秒", value: $interval, in: 2...120)
                Toggle("画面变化时才主动提醒", isOn: $adaptive)
                Toggle("允许 Coo 主动回应", isOn: $proactive)
                if let config = camera.config {
                    Text("Coo 当前：\(config.quality) · \(config.interval_sec) 秒 · \(config.proactive ? "主动" : "按需")")
                        .font(.caption).foregroundStyle(.secondary)
                    Button("应用设置") { Task { await camera.update(store: store, quality: quality, interval: interval, adaptive: adaptive, proactive: proactive) } }
                }
            }
        }.navigationTitle("摄像头观察").navigationBarTitleDisplayMode(.inline)
            .onAppear { camera.storeForCameraFrame = { link, id, data, capturedAt, changed in try await store.cameraFrame(link: link, id: id, bytes: data, capturedAt: capturedAt, changed: changed) } }
            .onDisappear { Task { await camera.stop(store: store) } }
            .onChange(of: scenePhase) { phase in if phase != .active { Task { await camera.stop(store: store) } } }
    }
}
